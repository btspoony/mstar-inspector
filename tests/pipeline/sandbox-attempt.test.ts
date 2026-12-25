
import { describe, expect, test } from "bun:test";
import type { ExecOutput } from "@cloudflare/workers-types";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { DestroyOutcome, MarkedRun, ProvisionOutcome, ReviewSandbox } from "../../src/pipeline/sandbox";
import { TEST_KEY } from "../helpers/consumer-fixtures";
import { fakeShimWriteProcess, isShimWrite } from "../helpers/sandbox-shim";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

import "../helpers/cloudflare-workers-mock";

const { SandboxV1, shellCommand } = await import("../../src/pipeline/sandbox");
const {
  AttemptUnknownError,
  ConfigUnresolvedError,
  ContainerLostBeforePaidError,
  ContainerUnavailableError,
  attemptMarker,
  attemptSandboxId,
  claimReviewAttempt,
  discardReviewAttempt,
  prepareReviewAttempt,
  runReviewAttempt,
} = await import("../../src/pipeline/review-attempt");

const ATTEMPT_A = "2b0c4f8e-7a11-4a4e-9b1f-2a5f4f2f1c01";
const ATTEMPT_B = "9d7e1a20-33c4-4f0b-8a6d-51c9d2e7b902";
const SHA = "a".repeat(40);
const RETAINED = { kind: "retained" } as const;

const encoder = new TextEncoder();

function bytes(text: string): ArrayBuffer {
  return encoder.encode(text).buffer as ArrayBuffer;
}

type MarkerContainer = {
  running: boolean;
  /** The incarnation's disk. Cleared whenever the container stops. */
  marker: string | null;
  images: Record<string, string>;
  startCalls: number;
  ran: string[];
  markerWrites: number;
  markerReads: number;
  /** What the process-evidence probe answers (the launch evidence's reader). */
  probeExit: number;
  probeStdout: string;
  execRejects: boolean;
  slow: Promise<void> | undefined;
  onMarkerRead: (() => void) | undefined;
  /** The runner-input bytes the shim write received. */
  writtenInput: Uint8Array[];
  destroyed: boolean;
  start(opts: unknown): void;
  setInactivityTimeout(ms: number): Promise<void>;
  exec(
    cmd: string[],
    opts?: unknown,
  ): Promise<{ output: () => Promise<ExecOutput>; stdin: WritableStream<Uint8Array> | null }>;
  destroy(): Promise<void>;
};

function makeContainer(running = false): MarkerContainer {
  const container: MarkerContainer = {
    running,
    marker: null,
    images: { sandbox: "registry.example/review-sandbox@sha256:abc" },
    startCalls: 0,
    ran: [],
    markerWrites: 0,
    markerReads: 0,
    probeExit: 0,
    probeStdout: "",
    execRejects: false,
    slow: undefined,
    onMarkerRead: undefined,
    writtenInput: [],
    destroyed: false,
    start() {
      container.startCalls += 1;
      container.running = true;
      // A start is a NEW incarnation on a fresh disk.
      container.marker = null;
    },
    async setInactivityTimeout() {},
    async exec(cmd, opts) {
      if (isShimWrite(cmd)) {
        container.ran.push("shim:write");
        return fakeShimWriteProcess((chunk) => container.writtenInput.push(chunk));
      }
      const command = cmd[cmd.length - 1] ?? "";
      const env = (opts as { env?: Record<string, string> } | undefined)?.env ?? {};
      const answer = (stdout: string, exitCode: number) => ({
        output: async () =>
          ({ stdout: bytes(stdout), stderr: new ArrayBuffer(0), exitCode }) as unknown as ExecOutput,
        stdin: null,
      });
      if (command.includes("mstar-review-attempt")) {
        if (command.includes("printf")) {
          container.markerWrites += 1;
          container.marker = env["MSTAR_ATTEMPT_MARKER"] ?? "";
          return answer("", 0);
        }
        container.markerReads += 1;
        const served = container.marker === null ? answer("", 3) : answer(container.marker, 0);
        container.onMarkerRead?.();
        return served;
      }
      if (command.includes("/tmp/mstar-process/")) {
        container.ran.push(command);
        return answer(container.probeStdout, container.probeExit);
      }
      if (container.slow !== undefined && command.includes("slow")) await container.slow;
      if (container.execRejects) throw new Error("container exec reply lost");
      container.ran.push(command);
      return answer("ran", 0);
    },
    async destroy() {
      container.destroyed = true;
      container.running = false;
      container.marker = null;
    },
  };
  return container;
}

/** One incarnation's durable DO storage, shareable across rebuilt instances. */
type StorageDouble = Map<string, unknown>;

function storageDouble(): StorageDouble {
  return new Map<string, unknown>();
}

function makeDo(container: MarkerContainer, storage: StorageDouble = storageDouble()) {
  const ctx = {
    container,
    storage: {
      get: async (key: string) => storage.get(key),
      put: async (key: string, value: unknown) => void storage.set(key, value),
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
  };
  return new SandboxV1(ctx as never, {}) as unknown as ReviewSandbox;
}

function makeSwappableDo(container: MarkerContainer) {
  const ctx: { container: MarkerContainer; blockConcurrencyWhile: (fn: () => Promise<unknown>) => Promise<unknown> } = {
    container,
    blockConcurrencyWhile: (fn) => fn(),
  };
  const sandbox = new SandboxV1(
    {
      get container() {
        return ctx.container;
      },
      storage: {
        get: async () => undefined,
        put: async () => {},
      },
      blockConcurrencyWhile: ctx.blockConcurrencyWhile,
    } as never,
    {},
  ) as unknown as ReviewSandbox;
  return { sandbox, ctx };
}

type SandboxDouble = {
  events: string[];
  provision: (marker: string, opts: { deadlineEpochMs: number }) => Promise<ProvisionOutcome>;
  writeFile: (marker: string, path: string, content: Uint8Array) => Promise<{ kind: "written" | "not-running" | "marker-mismatch" | "marker-unreadable" | "retired" }>;
  runMarked: (marker: string, command: string) => Promise<MarkedRun>;
  destroyMarked: (marker: string) => Promise<DestroyOutcome>;
  runCommand: (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  destroy: () => Promise<void>;
};

function attemptSandboxDouble(decision: {
  provision?: "provisioned" | "unavailable" | "misconfigured" | "retired";
  marked?: "ran" | "reply-lost" | "not-running" | "marker-mismatch" | "marker-unreadable" | "retired";
  markedRejected?: boolean;
  destroy?: "destroyed" | "stopped" | "unknown";
}): SandboxDouble {
  const events: string[] = [];
  const sandbox = {
    events,
    provision: async (marker: string) => {
      events.push(`provision:${marker}`);
      return { kind: decision.provision ?? "provisioned" } as ProvisionOutcome;
    },
    writeFile: async (_marker: string, path: string, content: Uint8Array) => {
      events.push(`writeFile:${path}:${content.byteLength}`);
      if (decision.markedRejected === true) throw new Error("rpc lost");
      const kind = decision.marked ?? "ran";
      if (kind === "ran" || kind === "reply-lost") return { kind: "written" as const };
      return { kind } as { kind: "not-running" | "marker-mismatch" | "marker-unreadable" | "retired" };
    },
    runMarked: async (_marker: string, command: string) => {
      events.push(`marked:${command}`);
      if (decision.markedRejected === true) throw new Error("rpc lost");
      const kind = decision.marked ?? "ran";
      if (kind !== "ran") return { kind } as MarkedRun;
      const stdout = command.includes("rev-parse") ? `${SHA}\n` : "";
      return { kind: "ran" as const, stdout, stderr: "", exitCode: 0 };
    },
    destroyMarked: async () => {
      events.push("destroyMarked");
      return decision.destroy ?? "destroyed";
    },
    runCommand: async (command: string) => {
      events.push(`run:${command}`);
      return command.includes("rev-parse")
        ? { stdout: `${SHA}\n`, stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 };
    },
    destroy: async () => {
      events.push("destroy");
    },
  };
  return sandbox;
}

const PAYLOAD = {
  installation_id: 123,
  owner: "acme",
  repo: "widgets",
  pr_number: 42,
  head_sha: SHA,
  botRef: { appId: "app-id", botId: "app-id" },
} as unknown as ReviewJobPayload;

const GRANT = {
  token: "ghs_sandbox_read",
  permissions: { contents: "read", metadata: "read", pull_requests: "read" },
  repositorySelection: "selected",
  repositoryNames: ["widgets"],
};

function progress() {
  return {
    failureStage: "pipeline" as const,
    secretValues: [] as string[],
    runnerStartedAt: undefined,
    runnerReturned: false,
  };
}

function prepareInput(
  db: TestD1,
  sandbox: SandboxDouble,
  acquired: string[] = [],
  runnerCutoffMs: number = Date.now() + 120_000,
) {
  return {
    payload: PAYLOAD,
    deps: {
      env: { SANDBOX: {}, DB: db },
      getSandbox: async (_binding: unknown, id: string) => {
        acquired.push(id);
        return sandbox as never;
      },
    },
    commenter: { getInstallationToken: async () => GRANT as never },
    attemptId: ATTEMPT_A,
    identity: null,
    sandbox: null,
    onSandbox: () => {},
    progress: progress(),
    runnerCutoffMs,
  };
}

describe("attempt identity", () => {
  test("the container name and the marker derive from the attempt id alone", () => {
    expect(attemptSandboxId(ATTEMPT_A)).toBe(`review-${ATTEMPT_A}`);
    expect(attemptSandboxId(ATTEMPT_A)).not.toBe(attemptSandboxId(ATTEMPT_B));

    expect(attemptMarker(ATTEMPT_A)).toBe(`mstar.review-attempt/v1:${ATTEMPT_A}\n`);
    expect(attemptMarker(ATTEMPT_A)).toMatch(/^mstar\.review-attempt\/v1:[0-9a-f-]+\n$/);
    expect(attemptMarker(ATTEMPT_A.toUpperCase())).toBe(attemptMarker(ATTEMPT_A));
  });
});

describe("provision is the only way a slot starts", () => {
  const MARKER = attemptMarker(ATTEMPT_A);

  test("a stopped slot is started, marked and reported provisioned", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);

    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 60_000 })).toEqual({
      kind: "provisioned",
    });

    expect(container.startCalls).toBe(1);
    expect(container.marker).toBe(MARKER);
    expect(container.markerWrites).toBe(1);
  });

  test("a second provision on a running matching slot writes nothing", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);
    const deadlineEpochMs = Date.now() + 60_000;

    await sandbox.provision(MARKER, { deadlineEpochMs });
    expect(await sandbox.provision(MARKER, { deadlineEpochMs })).toEqual({ kind: "provisioned" });

    expect(container.startCalls).toBe(1);
    expect(container.markerWrites).toBe(1);
    // per entry: one read to decide, one read-back to prove what it carries
    expect(container.markerReads).toBe(4);
  });

  test("runMarked on a stopped slot answers not-running and calls start ZERO times", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);

    expect(await sandbox.runMarked(MARKER, shellCommand("cat result.json"))).toEqual({ kind: "not-running" });
    expect(container.startCalls).toBe(0);
    expect(container.ran).toEqual([]);
  });

  test("a fenced slot refuses provisioning: a rebuilt DO on the same storage answers retired and never starts", async () => {
    const storage = storageDouble();
    const first = makeContainer(false);
    const sandbox = makeDo(first, storage);
    const deadlineEpochMs = Date.now() + 60_000;
    await sandbox.provision(MARKER, { deadlineEpochMs });
    expect(await sandbox.destroyMarked(MARKER, RETAINED)).toBe("destroyed");

    const rebuiltOn = makeContainer(false);
    const rebuilt = makeDo(rebuiltOn, storage);

    expect(await rebuilt.provision(MARKER, { deadlineEpochMs })).toEqual({ kind: "retired" });
    expect(await rebuilt.runMarked(MARKER, shellCommand("cat result.json"))).toEqual({ kind: "retired" });
    expect(rebuiltOn.startCalls).toBe(0);
  });

  test("a stopped slot with no bound image answers misconfigured and starts nothing", async () => {
    const container = makeContainer(false);
    delete container.images.sandbox;
    const sandbox = makeDo(container);

    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 60_000 })).toEqual({
      kind: "misconfigured",
      reason: "image_missing",
    });
    expect(container.startCalls).toBe(0);
    expect(container.markerWrites).toBe(0);
  });

  test("a stopped slot with a retention proof is 'stopped' and fences the slot", async () => {
    const storage = storageDouble();
    const container = makeContainer(false);
    const sandbox = makeDo(container, storage);

    expect(await sandbox.destroyMarked(MARKER, RETAINED)).toBe("stopped");
    expect(container.destroyed).toBe(false);

    const rebuiltOn = makeContainer(false);
    const rebuilt = makeDo(rebuiltOn, storage);
    expect(await rebuilt.provision(MARKER, { deadlineEpochMs: Date.now() + 60_000 })).toEqual({
      kind: "retired",
    });
    expect(rebuiltOn.startCalls).toBe(0);
  });
});

describe("prepare provisions on every entry", () => {
  test("the container is resolved by attempt id and provisioned before the clone", async () => {
    const db = createMigratedTestD1();
    const sandbox = attemptSandboxDouble({});
    const acquired: string[] = [];

    const prepared = await prepareReviewAttempt(prepareInput(db, sandbox, acquired));

    expect(acquired).toEqual([`review-${ATTEMPT_A}`]);
    expect(prepared.headSha).toBe(SHA);
    expect(sandbox.events[0]).toBe(`provision:${attemptMarker(ATTEMPT_A)}`);
  });

  test("a second entry provisions the slot again instead of proving the old incarnation", async () => {
    const db = createMigratedTestD1();
    const sandbox = attemptSandboxDouble({});

    await prepareReviewAttempt(prepareInput(db, sandbox));
    await prepareReviewAttempt(prepareInput(db, sandbox));

    expect(sandbox.events.filter((event) => event.startsWith("provision:"))).toHaveLength(2);
    expect(sandbox.events.some((event) => event.startsWith("run:true"))).toBe(false);
  });

  test("provisioning inside the derived cutoff caps the deadline it grants", async () => {
    const db = createMigratedTestD1();
    const seen: number[] = [];
    const sandbox = attemptSandboxDouble({});
    sandbox.provision = async (_marker: string, opts: { deadlineEpochMs: number }) => {
      seen.push(opts.deadlineEpochMs - Date.now());
      return { kind: "provisioned" };
    };

    await prepareReviewAttempt(prepareInput(db, sandbox, [], Date.now() + 7_000));

    expect(seen).toHaveLength(1);
    expect(seen[0]!).toBeLessThanOrEqual(7_000);
    expect(seen[0]!).toBeGreaterThan(0);
  });

  test("an unavailable slot is transient (retryable), never an unknown", async () => {
    const db = createMigratedTestD1();
    const sandbox = attemptSandboxDouble({ provision: "unavailable" });

    await expect(prepareReviewAttempt(prepareInput(db, sandbox))).rejects.toBeInstanceOf(
      ContainerUnavailableError,
    );
    expect(sandbox.events.some((event) => event.startsWith("run:"))).toBe(false);
  });

  test("a retired slot is terminal: nothing is cloned on it", async () => {
    const db = createMigratedTestD1();
    const sandbox = attemptSandboxDouble({ provision: "retired" });

    await expect(prepareReviewAttempt(prepareInput(db, sandbox))).rejects.toThrow(/retired/);
    expect(sandbox.events.some((event) => event.startsWith("run:"))).toBe(false);
  });

  test("a slot with no bound image is a terminal setup fault, never a retryable start failure", async () => {
    const db = createMigratedTestD1();
    const sandbox = attemptSandboxDouble({ provision: "misconfigured" });

    await expect(prepareReviewAttempt(prepareInput(db, sandbox))).rejects.toBeInstanceOf(
      ConfigUnresolvedError,
    );
    expect(sandbox.events.some((event) => event.startsWith("run:"))).toBe(false);
  });
});

describe("collection refuses an unproven container", () => {
  const executionInput = (sandbox: SandboxDouble, db: TestD1) => ({
    // note: The paid step seals the session's gate credential set, so the host
    // channel carries the deployment's envelope key.
    deps: {
      log: { info: () => {}, warn: () => {} },
      env: { DB: db, DASHBOARD_ENCRYPTION_KEY: TEST_KEY },
    },
    deadlineMs: Date.now() + 600_000,
    sandbox: sandbox as never,
    headSha: SHA,
    token: "ghs_sandbox_read",
    level: "default" as const,
    appCfg: { keys: {}, modelChain: "opencode/deepseek-v4.1-flash" },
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
    progress: progress(),
    attemptId: ATTEMPT_A,
    identity: null,
  });

  test("a replaced marker at the pre-paid entry is lost-before-paid: nothing was charged", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({ marked: "marker-mismatch" });
    await expect(runReviewAttempt(executionInput(sandbox, db))).rejects.toBeInstanceOf(
      ContainerLostBeforePaidError,
    );

    expect(sandbox.events.filter((event) => event.startsWith("writeFile:"))).toHaveLength(1);
    expect(sandbox.events.filter((event) => event.startsWith("marked:"))).toEqual([]);
    expect(sandbox.events.filter((event) => event.includes("bun run"))).toEqual([]);
  });

  test("a rejected file-write RPC retains no document text in its cause", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({});
    const fragment = "review-snippet-alpha-not-a-secret";
    sandbox.writeFile = async () => {
      throw new Error(`rpc rejected payload ${fragment}`);
    };

    let thrown: unknown;
    try {
      await runReviewAttempt(executionInput(sandbox, db));
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(AttemptUnknownError);
    const failure = thrown as InstanceType<typeof AttemptUnknownError>;
    expect(failure.code).toBe("review.paid.reply_lost");
    expect(failure.cause).not.toContain(fragment);
    expect(failure.cause).toContain("the runner input file RPC failed");
  });

  test("a rejected guarded read is unknown, not an unreadable document", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({ markedRejected: true });
    await expect(runReviewAttempt(executionInput(sandbox, db))).rejects.toBeInstanceOf(AttemptUnknownError);
  });

  test("a matching live incarnation collects the result documents", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({ marked: "ran" });
    const execution = await runReviewAttempt(executionInput(sandbox, db));

    expect(execution.run.exitCode).toBe(0);
    expect(execution.appliedProvider).toBeNull();
    expect(sandbox.events.filter((event) => event.startsWith("marked:"))).toHaveLength(2);
  });

  test("two production executions mint DISTINCT runner-input paths", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({});
    const paths: string[] = [];
    const realWrite = sandbox.writeFile.bind(sandbox);
    let writes = 0;
    sandbox.writeFile = async (marker: string, path: string, content: Uint8Array) => {
      paths.push(path);
      writes += 1;
      // The first execution fails before its launch claim; the retry succeeds.
      if (writes === 1) throw new Error("rpc refused before the write");
      return realWrite(marker, path, content);
    };

    await expect(runReviewAttempt(executionInput(sandbox, db))).rejects.toBeInstanceOf(AttemptUnknownError);
    await expect(runReviewAttempt(executionInput(sandbox, db))).resolves.toBeDefined();

    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    for (const path of paths) {
      expect(path).toMatch(/^\/workspace\/review-input\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    const runner = sandbox.events.find((event) => event.startsWith("marked:") && event.includes("--input"));
    expect(runner).toContain(`--input '${paths[1]}'`);
  });

  test("a rejected paid RPC yields one bounded, sanitized cause at the caller boundary", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({});
    let marked = 0;
    sandbox.runMarked = async (_marker: string) => {
      marked += 1;
      // The first guarded exec is the paid runner (the input file write is not an exec).
      if (marked === 1) throw new Error(`rpc refused: key ${"k".repeat(1000)}`);
      return { kind: "ran", stdout: `${SHA}\n`, stderr: "", exitCode: 0 };
    };
    const input = executionInput(sandbox, db);
    input.deps.log = { info: () => {}, warn: () => {} };

    let thrown: unknown;
    try {
      await runReviewAttempt(input);
    } catch (err) {
      thrown = err;
    }

    const failure = thrown as InstanceType<typeof AttemptUnknownError>;
    expect(failure).toBeInstanceOf(AttemptUnknownError);
    expect(failure.code).toBe("review.paid.reply_lost");
    // The RPC path shares the boundary's bound: 300 chars including the suffix.
    expect(failure.cause!.length).toBeLessThanOrEqual(300);
    expect(failure.cause!.endsWith("ms)")).toBe(true);
    expect(failure.message.length).toBeLessThan(600);
  });

  test("an exec throw survives the real path into settlement with its bounded cause and retained container", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    // The REAL Durable Object and the REAL marker container: only the exec throws.
    const container = makeContainer(true);
    container.marker = attemptMarker(ATTEMPT_A);
    const sandbox = makeDo(container);
    const credential = "providerkey9a1fbc";
    const baseExec = container.exec.bind(container);
    container.exec = async (cmd, opts) => {
      const command = cmd[cmd.length - 1] ?? "";
      if (command.includes("bun run")) {
        // A real platform error echoing the command it could not run.
        throw new Error(`runner rpc failed: ${command} key ${credential} ${"z".repeat(900)}`);
      }
      return baseExec(cmd, opts);
    };

    const input = executionInput(sandbox as never, db);
    input.appCfg = { keys: { opencode: [credential] }, modelChain: "opencode/deepseek-v4.1-flash" };
    const attemptLog: Array<{ fields: Record<string, unknown>; msg: string | undefined }> = [];
    input.deps.log = {
      info: () => {},
      warn: (fields?: Record<string, unknown>, msg?: string) => attemptLog.push({ fields: fields ?? {}, msg }),
    };

    let thrown: unknown;
    try {
      await runReviewAttempt(input);
    } catch (err) {
      thrown = err;
    }

    const failureError = thrown as InstanceType<typeof AttemptUnknownError>;
    expect(failureError).toBeInstanceOf(AttemptUnknownError);
    expect(failureError.code).toBe("review.paid.reply_lost");
    // The cause rode the message, bounded, with the elapsed measurement reserved.
    const cause = failureError.cause!;
    expect(cause.startsWith("Error: runner rpc failed:")).toBe(true);
    expect(cause.length).toBeLessThanOrEqual(300);
    expect(cause).toMatch(/\(after \d+ms\)$/);
    expect(failureError.message).toContain(cause);
    expect(cause).toContain("[REDACTED]");
    // Neither the command text nor the credential behind stdin may survive.
    expect(cause).not.toContain("runner.ts");
    expect(cause).not.toContain("--input");
    expect(cause).not.toContain(credential);
    // The structured field a log query filters is emitted on the same throw.
    const paidWarn = attemptLog.find((line) => line.fields["exec_cause"] !== undefined);
    expect(paidWarn?.fields["exec_cause"]).toBe(cause);

    const { phaseFailureRecord, settleAttemptFailure, cleanupAttempt } = await import(
      "../../src/pipeline/review-attempt-execution"
    );
    const failure = phaseFailureRecord(
      {
        phase: "collect",
        stage: "runner",
        headSha: SHA,
        runnerReturned: true,
        tier: "default",
        budgetMs: 0,
        changedLines: null,
        sendAttemptPublicationId: null,
      },
      thrown,
    );
    if (failure === null) throw new Error("the lost reply was not classified");
    expect(failure).toMatchObject({
      class: "unknown",
      containerStateUnknown: true,
      code: "review.paid.reply_lost",
    });

    // The REAL settlement branch: an unobservable paid step concludes nothing.
    const { createFailureStore } = await import("../../src/store/failure-store");
    const settlementLog: Array<{ fields: Record<string, unknown>; msg: string | undefined }> = [];
    // Cleanup reaches its container through the SAME handle the attempt used:
    // without this wiring a broken veto could not be told apart from a broken
    // handle resolver, which is exactly what the previous round failed to test.
    const destroyMarked = sandbox.destroyMarked.bind(sandbox);
    let destroyAttempts = 0;
    sandbox.destroyMarked = async (...args) => {
      destroyAttempts += 1;
      return destroyMarked(...args);
    };
    const deps = {
      env: { DB: db, SANDBOX: "sandbox-binding" },
      getSandbox: async () => sandbox,
      log: {
        info: () => {},
        warn: (fields: Record<string, unknown>, msg?: string) => settlementLog.push({ fields, msg }),
        error: () => {},
      },
      failureStore: createFailureStore(db as never),
      checkSettlements: new Map(),
    } as unknown as Parameters<typeof settleAttemptFailure>[0];
    const ref = {
      attemptId: ATTEMPT_A,
      payload: PAYLOAD,
      level: "default" as const,
      inflight: null,
    } as unknown as Parameters<typeof settleAttemptFailure>[1];

    expect(await settleAttemptFailure(deps, ref, failure, null)).toEqual({ kind: "unknown" });
    expect(settlementLog.some((line) => line.fields["event"] === "review_unresolved")).toBe(true);
    // And the retention veto the settlement leaves behind: nothing destroys a
    // container whose paid state was never observed. Two independent paths to
    // the same veto: the unreadable `launched` row alone, and the workflow's
    // derived `unproven` flag.
    expect(await cleanupAttempt(deps, ref, { headSha: SHA })).toEqual({ retention: "unknown", released: false });
    expect(await cleanupAttempt(deps, ref, { headSha: SHA, unproven: true })).toEqual({ retention: "unknown", released: false });
    // The wired handle WOULD destroy this container, so a cleanup that reached
    // it is observable: zero attempts is the veto, not a failed resolution.
    expect(destroyAttempts).toBe(0);
    expect(container.destroyed).toBe(false);
    expect(container.running).toBe(true);
    // Prove that observation is real (fails-first): the same handle destroys on
    // a retained proof.
    expect(await discardReviewAttempt(sandbox, ATTEMPT_A, RETAINED)).toBe("destroyed");
    expect(container.destroyed).toBe(true);
  });

  test("boundedRead's refusal message names the outcome it observed", async () => {
    const db = createMigratedTestD1();
    await claimReviewAttempt(db, ATTEMPT_A, Date.now(), null);
    const sandbox = attemptSandboxDouble({});
    // The pre-paid entry passes; every post-paid read then sees a dead slot.
    let marked = 0;
    sandbox.runMarked = async (_marker: string, command: string) => {
      marked += 1;
      // call 1 = the paid exec (the input file write is not an exec); the document reads follow.
      if (marked > 1) return { kind: "not-running" };
      const stdout = command.includes("rev-parse") ? `${SHA}\n` : "";
      return { kind: "ran", stdout, stderr: "", exitCode: 0 };
    };

    let message = "";
    try {
      await runReviewAttempt(executionInput(sandbox, db));
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toContain("not-running");
    expect(message).toContain("not collected");
    expect(sandbox.events).not.toContain("destroy");
  });
});

describe("destroy reports the slot's terminal state", () => {
  test("a replaced marker destroys nothing and reports unknown", async () => {
    const sandbox = attemptSandboxDouble({ marked: "marker-mismatch", destroy: "unknown" });
    expect(await discardReviewAttempt(sandbox as never, ATTEMPT_A, RETAINED)).toBe("unknown");
    expect(sandbox.events).not.toContain("destroy");
  });

  test("a matching live incarnation is destroyed", async () => {
    const sandbox = attemptSandboxDouble({});
    expect(await discardReviewAttempt(sandbox as never, ATTEMPT_A, RETAINED)).toBe("destroyed");
    expect(sandbox.events).toContain("destroyMarked");
  });

  test("a slot the platform already stopped reports stopped, which still releases capacity", async () => {
    const sandbox = attemptSandboxDouble({ destroy: "stopped" });
    expect(await discardReviewAttempt(sandbox as never, ATTEMPT_A, RETAINED)).toBe("stopped");
  });
});

describe("SandboxV1 marker gate", () => {
  const MARKER_A = attemptMarker(ATTEMPT_A);

  test("a probe never starts a container and never runs a command on a dead one", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);

    expect(await sandbox.runMarked(MARKER_A, shellCommand("cat result.json"))).toEqual({ kind: "not-running" });
    expect(await sandbox.destroyMarked(MARKER_A, RETAINED)).toBe("stopped");

    expect(container.startCalls).toBe(0);
    expect(container.ran).toEqual([]);
    expect(container.destroyed).toBe(false);
  });

  test("a live container without this attempt's marker runs and destroys nothing", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = attemptMarker(ATTEMPT_B);

    expect(await sandbox.runMarked(MARKER_A, shellCommand("cat result.json"))).toEqual({
      kind: "marker-mismatch",
    });
    expect(await sandbox.destroyMarked(MARKER_A, RETAINED)).toBe("unknown");

    expect(container.ran).toEqual([]);
    expect(container.destroyed).toBe(false);
  });

  test("a replacement between preparation and the gated operation refuses both", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);
    await sandbox.provision(MARKER_A, { deadlineEpochMs: Date.now() + 60_000 });

    container.marker = null;

    expect(await sandbox.runMarked(MARKER_A, shellCommand("cat result.json"))).toEqual({
      kind: "marker-mismatch",
    });
    expect(await sandbox.destroyMarked(MARKER_A, RETAINED)).toBe("unknown");
    expect(container.ran).toEqual([]);
    expect(container.destroyed).toBe(false);
  });

  test("a guarded command whose reply is lost reports reply-lost with the exec's cause", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;
    container.execRejects = true;

    const read = await sandbox.runMarked(MARKER_A, shellCommand("cat result.json"));
    // The classification still decides alone; the cause is the evidence that
    // used to be discarded here.
    if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
    expect(read.cause).toContain("container exec reply lost");
    expect(container.markerReads).toBe(1);
  });

  test("the proof and the action stay on the handle the probe read", async () => {
    const original = makeContainer(true);
    const replacement = makeContainer(true);
    original.marker = MARKER_A;
    const { sandbox, ctx } = makeSwappableDo(original);
    original.onMarkerRead = () => {
      ctx.container = replacement;
    };

    expect(await sandbox.runMarked(MARKER_A, shellCommand("cat result.json"))).toEqual({
      kind: "ran",
      stdout: "ran",
      stderr: "",
      exitCode: 0,
    });
    expect(original.ran).toEqual(["cat result.json"]);
    expect(replacement.ran).toEqual([]);

    ctx.container = original;
    expect(await sandbox.destroyMarked(MARKER_A, RETAINED)).toBe("destroyed");
    expect(original.destroyed).toBe(true);
    expect(replacement.destroyed).toBe(false);
  });

  test("the exclusive gate keeps a later command from slipping between proof and action", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;
    const { promise, resolve } = Promise.withResolvers<void>();
    container.slow = promise;

    const guardedRead = sandbox.runMarked(MARKER_A, shellCommand("slow-read"));
    const laterRun = sandbox.runCommand(shellCommand("later"));
    await Bun.sleep(0);

    expect(container.markerReads).toBe(1);
    expect(container.ran).toEqual([]);

    resolve();
    expect(await guardedRead).toEqual({ kind: "ran", stdout: "ran", stderr: "", exitCode: 0 });
    expect(await laterRun).toEqual({ stdout: "ran", stderr: "", exitCode: 0 });
    expect(container.ran).toEqual(["slow-read", "later"]);
  });

  test("a matching marker alone destroys nothing: only the two facts authorise it", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;

    expect(await sandbox.destroyMarked(MARKER_A, undefined as never)).toBe("unknown");
    expect(await sandbox.destroyMarked(MARKER_A, { kind: "failure" } as never)).toBe("unknown");
    expect(await sandbox.destroyMarked(MARKER_A, { kind: "budget" } as never)).toBe("unknown");
    expect(container.destroyed).toBe(false);
    expect(container.markerReads).toBe(0);
  });

  test("no-paid-work still requires the marker to match", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = attemptMarker(ATTEMPT_B);

    expect(await sandbox.destroyMarked(MARKER_A, { kind: "no-paid-work" })).toBe("unknown");
    expect(container.markerReads).toBe(1);
    expect(container.destroyed).toBe(false);

    expect(await sandbox.destroyMarked(attemptMarker(ATTEMPT_B), { kind: "no-paid-work" })).toBe("destroyed");
    expect(container.destroyed).toBe(true);
  });

  test("a matching marker with a retained proof allows collect-then-destroy", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);
    await sandbox.provision(MARKER_A, { deadlineEpochMs: Date.now() + 60_000 });

    expect(await sandbox.runMarked(MARKER_A, shellCommand("cat result.json"))).toEqual({
      kind: "ran",
      stdout: "ran",
      stderr: "",
      exitCode: 0,
    });
    expect(container.ran).toEqual(["cat result.json"]);

    expect(await sandbox.destroyMarked(MARKER_A, RETAINED)).toBe("destroyed");
    expect(container.destroyed).toBe(true);
  });
});

describe("SandboxV1 process observation gate", () => {
  const MARKER_A = attemptMarker(ATTEMPT_A);
  const DEADLINE = (): number => Date.now() + 60_000;

  test("a stopped slot is unavailable and starts nothing", async () => {
    const container = makeContainer(false);
    const sandbox = makeDo(container);

    expect(await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: DEADLINE() })).toEqual({
      state: "unavailable",
      pid: null,
      bootId: null,
      startedAt: null,
      launchNonce: null,
      exitCode: null,
      lastOutputAtMs: null,
      stdoutTail: null,
      stderrTail: null,
      complete: false,
    });
    expect(container.startCalls).toBe(0);
    expect(container.ran).toEqual([]);
  });

  test("a foreign marker reads no evidence at all, and still starts nothing", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = attemptMarker(ATTEMPT_B);

    expect((await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: DEADLINE() })).state).toBe(
      "unavailable",
    );
    expect(container.startCalls).toBe(0);
    expect(container.ran).toEqual([]);
    expect(container.markerReads).toBe(1);
  });

  test("a retired slot answers from the durable fence, without touching the container", async () => {
    const container = makeContainer(true);
    const storage = storageDouble();
    storage.set("attempt-revoked", true);
    const sandbox = makeDo(container, storage);

    expect((await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: DEADLINE() })).state).toBe(
      "unavailable",
    );
    expect(container.startCalls).toBe(0);
    expect(container.markerReads).toBe(0);
    expect(container.ran).toEqual([]);
  });

  test("a probe that cannot prove the boot is unavailable: a reused PID is never the same process", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;
    container.probeExit = 6;

    expect((await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: DEADLINE() })).state).toBe(
      "unavailable",
    );
    expect(container.startCalls).toBe(0);
    expect(container.ran).toHaveLength(1);
  });

  test("a live process is reported as running from its own evidence", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;
    container.probeStdout =
      ["boot=boot-a", "pid=99", "started=1700000000000", "nonce=nonce-launch-1", "state=running", "out="].join("\n") +
      "\n";

    expect(await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: DEADLINE() })).toEqual({
      state: "running",
      pid: 99,
      bootId: "boot-a",
      startedAt: 1_700_000_000_000,
      launchNonce: "nonce-launch-1",
      exitCode: null,
      lastOutputAtMs: null,
      stdoutTail: "",
      stderrTail: null,
      complete: false,
    });
    expect(container.startCalls).toBe(0);
    // The observation issued ONE probe, in the attempt's own directory.
    expect(container.ran).toHaveLength(1);
    expect(container.ran[0]).toContain(`dir=/tmp/mstar-process/${ATTEMPT_A}`);
  });

  test("a probe and a probe-only read use the FINAL second; the paid exec keeps its reserve", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;
    container.probeStdout = ["boot=boot-a", "pid=99", "started=1700000000000", "state=running"].join("\n") + "\n";
    // 700 ms left: inside the paid process's kill reserve AND inside the final
    // second, so only a probe-only admission can answer it.
    const finalSecond = (): number => Date.now() + 700;

    expect(await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: finalSecond() })).toMatchObject({
      state: "running",
      pid: 99,
    });
    expect(
      await sandbox.runMarked(MARKER_A, shellCommand("cat result"), {
        deadlineEpochMs: finalSecond(),
        probeOnly: true,
      }),
    ).toMatchObject({ kind: "ran" });
    // The PAID exec in the same window still refuses, so its kill reserve stands.
    expect(
      await sandbox.runMarked(MARKER_A, shellCommand("cat result"), { deadlineEpochMs: finalSecond() }),
    ).toMatchObject({ kind: "deadline-spent" });
  });

  test("a zero or spent deadline issues no probe work at all", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;

    expect((await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: Date.now() })).state).toBe(
      "unavailable",
    );
    expect((await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: Date.now() - 1 })).state).toBe(
      "unavailable",
    );
    expect(
      await sandbox.runMarked(MARKER_A, shellCommand("cat result"), {
        deadlineEpochMs: Date.now(),
        probeOnly: true,
      }),
    ).toMatchObject({ kind: "deadline-spent" });
    expect(container.markerReads).toBe(0);
    expect(container.ran).toEqual([]);
  });

  test("a spent deadline reads no marker and runs no probe", async () => {
    const container = makeContainer(true);
    const sandbox = makeDo(container);
    container.marker = MARKER_A;

    expect(
      (await sandbox.observeProcess(MARKER_A, ATTEMPT_A, { deadlineEpochMs: Date.now() - 1 })).state,
    ).toBe("unavailable");
    expect(container.markerReads).toBe(0);
    expect(container.ran).toEqual([]);
  });
});
