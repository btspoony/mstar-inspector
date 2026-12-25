import { describe, expect, spyOn, test } from "bun:test";
import { createMigratedTestD1 } from "../store/helpers";
import { appendAttemptEvents, readAttemptEvents } from "../../src/store/attempt-log-store";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import type { AttemptEventEnvelope } from "../../src/contracts/log-event";
import type {
  DetachedStart,
  ExecStreamEvidence,
  MarkedRun,
  PreemptOutcome,
  ReviewSandbox,
  RunTaken,
} from "../../src/pipeline/sandbox";
import type { ReviewAttemptProgress } from "../../src/pipeline/review-attempt";
import type { CapabilityRecord } from "../../packages/shared/src/capability-token";
import { withFrozenClock } from "../helpers/clock";
import "../helpers/cloudflare-workers-mock";

// The module mock must be registered before `cloudflare:workers` resolves, so
// these load dynamically exactly as `sandbox.test.ts` does (test-only seam).
const { observeSandbox, drainSandboxDiagnostics, nextAttemptEventMs, releaseAttemptEventClock } =
  await import("../../src/pipeline/sandbox-observer");
const { shellCommand } = await import("../../src/pipeline/sandbox");

const MARKER = "mstar.review-attempt/v1:attempt-observer\n";
// sha256("test"): a real 64-hex worker digest, not a repeated character.
const RESULT_SHA256 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

describe("observeSandbox", () => {
  test("the wrapped sandbox exposes observation and forwards it, secrets included", async () => {
    const seen: Array<{ marker: string; attemptId: string; deadlineEpochMs: number; redact: readonly string[] | undefined }> =
      [];
    const observed = observeSandbox(
      handleOf({
        observeProcess: async (marker, attemptId, opts) => {
          seen.push({ marker, attemptId, deadlineEpochMs: opts.deadlineEpochMs, redact: opts.redact });
          return {
            state: "exited",
            pid: 4242,
            bootId: "boot-a",
            startedAt: 1_700_000_000_000,
            launchNonce: null,
            exitCode: 0,
            lastOutputAtMs: null,
            stdoutTail: "tail",
            stderrTail: null,
            complete: true,
          };
        },
      }),
      { attemptId: "attempt-1", progress: progressOf(["cred-1"]) },
    );

    expect(await observed.observeProcess(MARKER, "attempt-1", { deadlineEpochMs: 99, redact: ["cred-1"] })).toEqual({
      state: "exited",
      pid: 4242,
      bootId: "boot-a",
      startedAt: 1_700_000_000_000,
      launchNonce: null,
      exitCode: 0,
      lastOutputAtMs: null,
      stdoutTail: "tail",
      stderrTail: null,
      complete: true,
    });
    expect(seen).toEqual([{ marker: MARKER, attemptId: "attempt-1", deadlineEpochMs: 99, redact: ["cred-1"] }]);
  });
});

describe("observeSandbox process observation evidence", () => {
  test("records one bounded, redacted event per probe without the launch nonce", async () => {
    const attemptId = "att-observed";
    const raw = createMigratedTestD1();
    const answers = [
      {
        state: "running" as const,
        pid: 4242,
        bootId: "boot-a",
        startedAt: 1_700_000_000_000,
        launchNonce: "launch-nonce-1",
        exitCode: null,
        lastOutputAtMs: null,
        stdoutTail: "starting\n",
        stderrTail: null,
        complete: false,
      },
      {
        state: "exited" as const,
        pid: 4242,
        bootId: "boot-a",
        startedAt: 1_700_000_000_000,
        launchNonce: "launch-nonce-1",
        exitCode: 3,
        lastOutputAtMs: null,
        stdoutTail: `cred-1 ${"x".repeat(20_000)}`,
        stderrTail: "cred-1 stderr",
        complete: true,
      },
    ];
    const observed = observeSandbox(
      handleOf({
        observeProcess: async () => answers.shift()!,
      }),
      { attemptId, progress: progressOf(["cred-1"]) },
    );

    await observed.observeProcess(MARKER, attemptId, { deadlineEpochMs: 99 });
    await observed.observeProcess(MARKER, attemptId, { deadlineEpochMs: 99 });

    const events = only(await persisted(raw, attemptId), "sandbox_process_observed");
    expect(events.map((event) => event.data.state)).toEqual(["running", "exited"]);
    expect(events[1]!.data).toMatchObject({
      state: "exited",
      pid: 4242,
      boot_id: "boot-a",
      started_at: 1_700_000_000_000,
      exit_code: 3,
      complete: true,
    });
    expect(events[1]!.data.stdout_tail).not.toContain("cred-1");
    // 20 KiB is above the event data bound: the builder performs and NAMES the
    // cut instead of the proxy shortening it silently.
    expect(events[1]!.data.truncated).toContain("stdout_tail");
    expect(events[1]!.data.stderr_tail).not.toContain("cred-1");
    expect(events[1]!.data.stderr_tail).toContain("stderr");
    // The ownership nonce never becomes log content.
    expect(JSON.stringify(events)).not.toContain("launch-nonce-1");
  });

  test("a routine tail above the command bound is retained rather than silently cut", async () => {
    const attemptId = "att-observed-routine";
    const raw = createMigratedTestD1();
    // 3.5 KiB: above COMMAND_TAIL_BYTES (3 KiB), under the probe's 4 KiB bound.
    const tail = "y".repeat(3_584);
    const observed = observeSandbox(
      handleOf({
        observeProcess: async () => ({
          state: "exited",
          pid: 7,
          bootId: "boot-7",
          startedAt: 1,
          launchNonce: null,
          exitCode: 0,
          lastOutputAtMs: null,
          stdoutTail: tail,
          stderrTail: null,
          complete: true,
        }),
      }),
      { attemptId, progress: progressOf() },
    );

    await observed.observeProcess(MARKER, attemptId, { deadlineEpochMs: 99 });

    const [event] = only(await persisted(raw, attemptId), "sandbox_process_observed");
    expect(event!.data.stdout_tail).toBe(tail);
    expect(event!.data.truncated).toBeUndefined();
  });

  test("two probe tails over the event bound are cut by the builder and named", async () => {
    const attemptId = "att-observed-cut";
    const raw = createMigratedTestD1();
    const tail = "z".repeat(4_096);
    const observed = observeSandbox(
      handleOf({
        observeProcess: async () => ({
          state: "exited",
          pid: 7,
          bootId: "boot-7",
          startedAt: 1,
          launchNonce: null,
          exitCode: 0,
          lastOutputAtMs: null,
          stdoutTail: tail,
          stderrTail: tail,
          complete: true,
        }),
      }),
      { attemptId, progress: progressOf() },
    );

    await observed.observeProcess(MARKER, attemptId, { deadlineEpochMs: 99 });

    const [event] = only(await persisted(raw, attemptId), "sandbox_process_observed");
    expect(new TextEncoder().encode(JSON.stringify(event!.data)).byteLength).toBeLessThanOrEqual(8_192);
    expect(event!.data.truncated).toContain("stdout_tail");
    expect(String(event!.data.stdout_tail).length).toBeLessThan(tail.length);
  });

  test("a probe that throws records unavailable and rethrows the same error", async () => {
    const attemptId = "att-probe-threw";
    const raw = createMigratedTestD1();
    const failure = new Error("probe rpc lost");
    const observed = observeSandbox(handleOf({ observeProcess: async () => Promise.reject(failure) }), {
      attemptId,
      progress: progressOf(),
    });

    let caught: unknown;
    try {
      await observed.observeProcess(MARKER, attemptId, { deadlineEpochMs: 99 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(failure);
    const [event] = only(await persisted(raw, attemptId), "sandbox_process_observed");
    expect(event!.outcome).toBe("unknown");
    expect(event!.data).toMatchObject({
      state: "unavailable",
      pid: null,
      boot_id: null,
      started_at: null,
      exit_code: null,
      complete: false,
      stdout_tail: null,
      stderr_tail: null,
    });
  });
});

function progressOf(secretValues: string[] = []): ReviewAttemptProgress {
  return {
    failureStage: "sandbox",
    secretValues,
    runnerStartedAt: undefined,
    runnerReturned: false,
  };
}

function handleOf(overrides: Partial<ReviewSandbox> = {}): ReviewSandbox {
  return {
    provision: async () => ({ kind: "provisioned" }),
    runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    runMarked: async () => ({ kind: "ran", stdout: "", stderr: "", exitCode: 0 }),
    writeFile: async () => ({ kind: "written" }),
    destroyMarked: async () => "destroyed",
    observeProcess: async () => ({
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
    }),
    destroy: async () => {},
    ...overrides,
  };
}

function evidenceOf(overrides: Partial<ExecStreamEvidence> = {}): ExecStreamEvidence {
  return {
    stdout_bytes: 38,
    stderr_bytes: 21,
    stdout_kept_bytes: 38,
    stderr_kept_bytes: 21,
    stdout_tail: '{"schema":"mstar.review/v1"}\n',
    stderr_tail: "review stage seats\n",
    milestones: [
      { ts_ms: 1, runner_event: "review_stage", line: '{"event":"review_stage","stage":"seats"}' },
      { ts_ms: 2, runner_event: "runner_heartbeat", line: '{"event":"runner_heartbeat"}' },
    ],
    notices: [{ notice: "stderr_capped", detail: "max_lines=200" }],
    facts: [{ fact: "credential_pool", line: '{"event":"credential_pool","state":"accepted"}' }],
    result: {
      result_kind: "review_envelope",
      schema: "mstar.review/v1",
      verdict: "approve",
      score_pct: 91,
      findings: { "must-fix": 1, "should-fix": 0, "may-fix": 0, nit: 2 },
      coverage: null,
      budget: null,
      applied_model: null,
      bytes: 38,
      sha256: RESULT_SHA256,
      exit_code: 0,
      omitted: ["applied_model"],
      omission_complete: true,
    },
    ...overrides,
  };
}

/** The Workflow's diagnostic step: drain the batches, then persist each. */
async function persisted(db: D1Like, attemptId: string): Promise<AttemptEventEnvelope[]> {
  for (const batch of drainSandboxDiagnostics(attemptId)) await appendAttemptEvents(db, batch);
  return readAttemptEvents(db, attemptId);
}

function only(events: AttemptEventEnvelope[], name: string): AttemptEventEnvelope[] {
  return events.filter((event) => event.event === name);
}

describe("observeSandbox transparency", () => {
  test("a proxied runCommand returns the same result and stores one command event with byte counts and tails", async () => {
    const attemptId = "att-command";
    const raw = createMigratedTestD1();
    const returned = { stdout: "diff --git a\n+b\n", stderr: "warning\n", exitCode: 0 };
    const observed = observeSandbox(handleOf({ runCommand: async () => returned }), {
      attemptId,
      progress: progressOf(),
    });

    const result = await observed.runCommand(shellCommand("git diff"), { cwd: "/workspace" });

    expect(result).toBe(returned);
    const events = await persisted(raw, attemptId);
    const [command] = only(events, "sandbox_command_finished");
    expect(command!.data).toMatchObject({
      method: "run_command",
      paid: false,
      cwd: "/workspace",
      env_keys: [],
      result: "ran",
      exit_code: 0,
      stdout_bytes: 16,
      stderr_bytes: 8,
      evidence_status: "none",
    });
    expect(command!.data.stdout_tail).toBe(returned.stdout);
    expect(command!.data.stderr_tail).toBe(returned.stderr);
  });

  test("a thrown runCommand rethrows the same error object and stores result threw", async () => {
    const attemptId = "att-thrown";
    const raw = createMigratedTestD1();
    const failure = new Error("container not running");
    const observed = observeSandbox(handleOf({ runCommand: async () => Promise.reject(failure) }), {
      attemptId,
      progress: progressOf(),
    });

    let caught: unknown;
    try {
      await observed.runCommand(shellCommand("git fetch"));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(failure);
    const [command] = only(await persisted(raw, attemptId), "sandbox_command_finished");
    expect(command!.data).toMatchObject({ method: "run_command", result: "threw", cause: "container not running" });
  });

  test("a marked command records its diagnostic representation on success and on throw", async () => {
    const attemptId = "att-diagnostic-command";
    const raw = createMigratedTestD1();
    const nonce = "3f1c9a52-7c1e-4c02-9f5e-2a0f2e1d8b77";
    const real = shellCommand(`[ "$(cat /tmp/x)" = '${nonce}' ] && printf ok`);
    const recorded = shellCommand("[ \"$(cat /tmp/x)\" = '<launch-nonce>' ] && printf ok");
    const seen: string[] = [];
    let throwNext = false;
    const observed = observeSandbox(
      handleOf({
        runMarked: async (_marker, command) => {
          seen.push(command);
          if (throwNext) throw new Error("the marked read threw");
          return { kind: "ran", stdout: "", stderr: "", exitCode: 0 };
        },
      }),
      { attemptId, progress: progressOf() },
    );

    await observed.runMarked(MARKER, real, { probeOnly: true, diagnosticCommand: recorded });
    throwNext = true;
    await expect(
      observed.runMarked(MARKER, real, { probeOnly: true, diagnosticCommand: recorded }),
    ).rejects.toThrow("the marked read threw");

    // The handle executed the REAL command; only the recorded form is redacted.
    expect(seen).toEqual([real, real]);
    const commands = only(await persisted(raw, attemptId), "sandbox_command_finished");
    expect(commands.map((event) => event.data.result)).toEqual(["ran", "threw"]);
    for (const event of commands) {
      expect(String(event.data.command)).toContain("<launch-nonce>");
      expect(String(event.data.command)).not.toContain(nonce);
    }
  });

  test("destroyMarked and destroy are forwarded and record nothing", async () => {
    const attemptId = "att-destroy";
    const calls: string[] = [];
    const observed = observeSandbox(
      handleOf({
        destroyMarked: async () => {
          calls.push("destroyMarked");
          return "stopped";
        },
        destroy: async () => {
          calls.push("destroy");
        },
      }),
      { attemptId, progress: progressOf() },
    );

    expect(await observed.destroyMarked(MARKER, { kind: "retained" })).toBe("stopped");
    await observed.destroy();

    expect(calls).toEqual(["destroyMarked", "destroy"]);
    expect(drainSandboxDiagnostics(attemptId)).toEqual([]);
  });

  test("revoke stays absent when the handle has none and is forwarded when it has one", async () => {
    const attemptId = "att-revoke";
    const observed = observeSandbox(handleOf(), { attemptId, progress: progressOf() });
    expect(observed.revoke).toBeUndefined();
    expect(observed.preempt).toBeUndefined();

    const revoked = observeSandbox(
      handleOf({ revoke: async () => ({ revoked: true, running: false }) }),
      { attemptId, progress: progressOf() },
    );
    expect(await revoked.revoke?.()).toEqual({ revoked: true, running: false });

    const seen: Array<{ marker: string; attemptId: string; graceMs: number }> = [];
    const outcome: PreemptOutcome = {
      kind: "preempted",
      mode: "pgid-kill",
      exitCode: 143,
      launchNonce: "nonce-1",
      tokenUsage: '{"total":1}',
    };
    const preempted = observeSandbox(
      handleOf({
        preempt: async (marker, attempt, opts) => {
          seen.push({ marker, attemptId: attempt, graceMs: opts.graceMs });
          return outcome;
        },
      }),
      { attemptId, progress: progressOf() },
    );
    expect(await preempted.preempt?.(MARKER, "att-preempt", { graceMs: 2500 })).toBe(outcome);
    expect(seen).toEqual([{ marker: MARKER, attemptId: "att-preempt", graceMs: 2500 }]);
    expect(drainSandboxDiagnostics(attemptId)).toEqual([]);
  });

  test("armLlmProxy stays absent when the handle has none and forwards to the handle when it has one", async () => {
    const attemptId = "att-arm";
    const plain = observeSandbox(handleOf(), { attemptId, progress: progressOf() });
    expect(plain.armLlmProxy).toBeUndefined();

    const seen: CapabilityRecord[] = [];
    const receivers: unknown[] = [];
    const armed = handleOf({
      async armLlmProxy(this: ReviewSandbox, record: CapabilityRecord) {
        receivers.push(this);
        seen.push(record);
      },
    });
    const observed = observeSandbox(armed, { attemptId, progress: progressOf() });
    const record = { attemptId } as CapabilityRecord;
    await observed.armLlmProxy?.(record);

    expect(seen).toEqual([record]);
    expect(receivers).toEqual([armed]);
    expect(drainSandboxDiagnostics(attemptId)).toEqual([]);
  });

  test("runDetached and takeRun stay absent when the handle has none and are forwarded when it has them", async () => {
    const attemptId = "att-detached";
    const plain = observeSandbox(handleOf(), { attemptId, progress: progressOf() });
    expect(plain.runDetached).toBeUndefined();
    expect(plain.takeRun).toBeUndefined();

    const started: DetachedStart = { kind: "started", pid: 4242 };
    const taken: RunTaken = { kind: "ran", stdout: "out", stderr: "", exitCode: 0 };
    const seen: unknown[] = [];
    const observed = observeSandbox(
      handleOf({
        runDetached: async (marker, command, opts, execObserve) => {
          seen.push([marker, command, opts, execObserve]);
          return started;
        },
        takeRun: async (marker, attempt) => {
          seen.push([marker, attempt]);
          return taken;
        },
      }),
      { attemptId, progress: progressOf() },
    );
    const command = shellCommand("bun run runner.ts");
    const execObserve = { attemptId: "attempt-1", redact: [] };

    expect(await observed.runDetached!(MARKER, command, { deadlineEpochMs: 123 }, execObserve)).toBe(started);
    expect(await observed.takeRun!(MARKER, "attempt-1")).toBe(taken);
    expect(seen).toEqual([
      [MARKER, command, { deadlineEpochMs: 123 }, execObserve],
      [MARKER, "attempt-1"],
    ]);
    expect(drainSandboxDiagnostics(attemptId)).toEqual([]);
  });

  test("a command returns immediately and the drained batch is persisted later", async () => {
    const attemptId = "att-handoff";
    const raw = createMigratedTestD1();
    const returned = { stdout: "ok", stderr: "", exitCode: 0 };
    const observed = observeSandbox(handleOf({ runCommand: async () => returned }), {
      attemptId,
      progress: progressOf(),
    });

    const started = Date.now();
    const result = await observed.runCommand(shellCommand("git status"));
    const elapsed = Date.now() - started;

    expect(result).toBe(returned);
    expect(elapsed).toBeLessThan(250);
    // The paid step only hands the batch over; the diagnostic step persists it.
    const batches = drainSandboxDiagnostics(attemptId);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);
    await appendAttemptEvents(raw, batches[0]!);
    const [command] = only(await readAttemptEvents(raw, attemptId), "sandbox_command_finished");
    expect(command!.data).toMatchObject({ method: "run_command", result: "ran" });
  });

  test("a replayed reader persists the recorded batch after the buffer is gone", async () => {
    const attemptId = "att-replay";
    const raw = createMigratedTestD1();
    const observed = observeSandbox(
      handleOf({ runCommand: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }) }),
      { attemptId, progress: progressOf() },
    );
    await observed.runCommand(shellCommand("git status"));

    // What the Workflow records in the step result…
    const recorded = drainSandboxDiagnostics(attemptId);
    expect(recorded).toHaveLength(1);
    // …is all a replay gets: the process-global buffer is gone.
    expect(drainSandboxDiagnostics(attemptId)).toEqual([]);

    for (const batch of recorded) await appendAttemptEvents(raw, batch);
    expect(only(await readAttemptEvents(raw, attemptId), "sandbox_command_finished")).toHaveLength(1);
  });

  test("a stalled persistence target never reaches the command path", async () => {
    const attemptId = "att-stalled";
    const statement = {
      bind: () => statement,
      run: async () => ({ meta: { changes: 0 } }),
      all: async () => ({ results: [] }),
    } as unknown as D1StatementLike;
    const stalled = {
      prepare: () => statement,
      batch: () => new Promise(() => {}),
    } as unknown as D1Like;
    const returned = { stdout: "ok", stderr: "", exitCode: 0 };
    const observed = observeSandbox(handleOf({ runCommand: async () => returned }), {
      attemptId,
      progress: progressOf(),
    });

    expect(await observed.runCommand(shellCommand("git status"))).toBe(returned);
    const batches = drainSandboxDiagnostics(attemptId);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);
    // The later diagnostic step is where the stalled write lives; it is bounded
    // by the store and never throws.
    for (const batch of batches) await appendAttemptEvents(stalled, batch);
  });

  test("a failing persistence target leaves the command result and error identity intact", async () => {
    const attemptId = "att-broken-db";
    const broken = {
      prepare: () => {
        throw new Error("db down");
      },
      batch: async () => {
        throw new Error("db down");
      },
    } as unknown as D1Like;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const returned = { stdout: "ok", stderr: "", exitCode: 0 };
      const failure = new Error("still broken");
      const observed = observeSandbox(
        handleOf({
          runCommand: async (command) =>
            String(command).includes("fail") ? Promise.reject(failure) : returned,
        }),
        { attemptId, progress: progressOf() },
      );

      expect(await observed.runCommand(shellCommand("git status"))).toBe(returned);
      let caught: unknown;
      try {
        await observed.runCommand(shellCommand("fail"));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(failure);

      const batches = drainSandboxDiagnostics(attemptId);
      expect(batches).toHaveLength(2);
      for (const batch of batches) expect(await appendAttemptEvents(broken, batch)).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  test("a diagnostic construction failure leaves the command result and error identity intact", async () => {
    const attemptId = "att-diag-throw";
    const failure = new Error("command still broken");
    const progress = progressOf();
    Object.defineProperty(progress, "failureStage", {
      get() {
        throw new Error("diagnostic boom");
      },
    });
    const returned = { stdout: "ok", stderr: "", exitCode: 0 };
    const observed = observeSandbox(
      handleOf({
        runCommand: async (command) =>
          String(command).includes("fail") ? Promise.reject(failure) : returned,
      }),
      { attemptId, progress },
    );

    expect(await observed.runCommand(shellCommand("git status"))).toBe(returned);
    let caught: unknown;
    try {
      await observed.runCommand(shellCommand("fail"));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(failure);

    const run: MarkedRun = { kind: "ran", stdout: "{}", stderr: "", exitCode: 0, evidence: evidenceOf() };
    const paid = observeSandbox(handleOf({ runMarked: async () => run }), { attemptId, progress });
    expect(
      await paid.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [] }),
    ).toBe(run);
    expect(drainSandboxDiagnostics(attemptId)).toEqual([]);
  });

  test("a deep buffered JSON document never replaces a successful result", async () => {
    const attemptId = "att-deep";
    // A deeply nested one-line document makes the recursive sanitizer throw;
    // with secrets present it must still not escape as a command failure.
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
    const returned = { stdout: "", stderr: `${deep}\n`, exitCode: 0 };
    const observed = observeSandbox(handleOf({ runCommand: async () => returned }), {
      attemptId,
      progress: progressOf(["deep-secret-9f3a2b"]),
    });

    expect(await observed.runCommand(shellCommand("cat deep.json"))).toBe(returned);
    drainSandboxDiagnostics(attemptId);
  });
});

describe("observeSandbox paid exec evidence", () => {
  test("a runMarked with evidence stores one command event, one output per stream, milestones, notices, facts and the result", async () => {
    const attemptId = "att-paid";
    const raw = createMigratedTestD1();
    const evidence = evidenceOf();
    const run: MarkedRun = { kind: "ran", stdout: "{}", stderr: "tail\n", exitCode: 0, evidence };
    const observed = observeSandbox(handleOf({ runMarked: async () => run }), {
      attemptId,
      progress: progressOf(),
    });

    const result = await observed.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { cwd: "/workspace", env: { PROVIDER_KEY: "unshaped-secret-9f3a2b" } },
      { attemptId, redact: [] },
    );

    expect(result).toBe(run);
    const events = await persisted(raw, attemptId);
    const commands = only(events, "sandbox_command_finished");
    expect(commands).toHaveLength(1);
    expect(commands[0]!.data).toMatchObject({
      method: "run_marked",
      paid: true,
      result: "ran",
      evidence_status: "captured",
      stdout_bytes: 38,
      stderr_bytes: 21,
      env_keys: ["PROVIDER_KEY"],
    });
    expect(only(events, "sandbox_output").map((event) => event.data.stream).sort()).toEqual([
      "stderr",
      "stdout",
    ]);
    expect(only(events, "runner_milestone")).toHaveLength(2);
    expect(only(events, "sandbox_stream_notice")[0]!.data).toMatchObject({
      notice: "stderr_capped",
      detail: "max_lines=200",
    });
    expect(only(events, "runner_fact")[0]!.data).toMatchObject({ fact: "credential_pool" });
    const [summary] = only(events, "runner_result");
    expect(summary!.data).toMatchObject({
      result_kind: "review_envelope",
      schema: "mstar.review/v1",
      verdict: "approve",
      score_pct: 91,
      applied_model: null,
      sha256: RESULT_SHA256,
      exit_code: 0,
    });
    expect(only(events, "sandbox_output").map((event) => event.data.truncated)).toEqual([false, false]);
    expect(JSON.stringify(events)).not.toContain("unshaped-secret-9f3a2b");
  });

  test("a runMarked without evidence stores the command event only", async () => {
    const attemptId = "att-paid-lost";
    const raw = createMigratedTestD1();
    const observed = observeSandbox(
      handleOf({ runMarked: async () => ({ kind: "reply-lost", cause: "socket closed" }) }),
      { attemptId, progress: progressOf() },
    );

    const result = await observed.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId, redact: [] },
    );

    expect(result).toEqual({ kind: "reply-lost", cause: "socket closed" });
    const events = await persisted(raw, attemptId);
    expect(only(events, "sandbox_command_finished")).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({
      method: "run_marked",
      paid: true,
      result: "reply_lost",
      cause: "socket closed",
      evidence_status: "unavailable",
    });
    expect(events[0]!.error_code).toBe("review.paid.reply_lost");
  });

  test("env values never reach a stored field while their names do", async () => {
    const attemptId = "att-env";
    const raw = createMigratedTestD1();
    const observed = observeSandbox(
      handleOf({ runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }) }),
      { attemptId, progress: progressOf(["ghs_exact_secret_1234"]) },
    );

    await observed.runCommand(shellCommand("git fetch"), {
      cwd: "/workspace",
      env: {
        GITHUB_TOKEN: "ghs_exact_secret_1234",
        REVIEW_PROVIDER_KEY: "provider-secret-abcd",
      },
    });

    const [command] = only(await persisted(raw, attemptId), "sandbox_command_finished");
    expect(command!.data.env_keys).toEqual(["GITHUB_TOKEN", "REVIEW_PROVIDER_KEY"]);
    expect(JSON.stringify(command)).not.toContain("ghs_exact_secret_1234");
    expect(JSON.stringify(command)).not.toContain("provider-secret-abcd");
  });

  test("a secret in a JSON stderr line and a raw secret in stdout do not survive in the tails", async () => {
    const attemptId = "att-secret-tails";
    const raw = createMigratedTestD1();
    const secret = "unshaped-credential-9f3a2b";
    const observed = observeSandbox(
      handleOf({
        runCommand: async () => ({
          stdout: `plain output token ${secret}\n`,
          stderr: `${JSON.stringify({ message: `credential ${secret}` })}\n`,
          exitCode: 0,
        }),
      }),
      { attemptId, progress: progressOf([secret]) },
    );

    await observed.runCommand(shellCommand("git fetch"));

    const [command] = only(await persisted(raw, attemptId), "sandbox_command_finished");
    expect(command!.data.stdout_tail).toBe("plain output token [REDACTED]\n");
    expect(command!.data.stderr_tail).not.toContain(secret);
    expect(JSON.stringify(command)).not.toContain(secret);
  });

  test("an escaped credential used as a JSON object key is redacted before it is stored", async () => {
    const attemptId = "att-json-key";
    const raw = createMigratedTestD1();
    const secret = 'quote"back\\slash-9f3a2b';
    const observed = observeSandbox(
      handleOf({
        runCommand: async () => ({
          stdout: "",
          stderr: `${JSON.stringify({ [secret]: "value", nested: { [secret]: secret } })}\n`,
          exitCode: 0,
        }),
      }),
      { attemptId, progress: progressOf([secret]) },
    );

    await observed.runCommand(shellCommand("git fetch"));

    const [command] = only(await persisted(raw, attemptId), "sandbox_command_finished");
    const stored = String(command!.data.stderr_tail);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(stored).toContain("[REDACTED]");
  });

  test("stream metadata comes from kept original bytes, clamped to the total", async () => {
    const attemptId = "att-kept";
    const raw = createMigratedTestD1();
    const evidence = evidenceOf({
      stdout_bytes: 100,
      stderr_bytes: 50,
      stdout_kept_bytes: 40,
      stderr_kept_bytes: 500,
      stdout_tail: "partial",
      stderr_tail: "tail",
    });
    const run: MarkedRun = { kind: "ran", stdout: "partial", stderr: "tail", exitCode: 0, evidence };
    const observed = observeSandbox(handleOf({ runMarked: async () => run }), {
      attemptId,
      progress: progressOf(),
    });

    await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [] });

    const outputs = only(await persisted(raw, attemptId), "sandbox_output");
    const stdout = outputs.find((event) => event.data.stream === "stdout")!;
    const stderr = outputs.find((event) => event.data.stream === "stderr")!;
    expect(stdout.data).toMatchObject({ bytes_total: 100, bytes_kept: 40, truncated: true });
    expect(stderr.data).toMatchObject({ bytes_total: 50, bytes_kept: 50, truncated: false });
  });

  test("ordinary seat coverage survives persistence with its scope", async () => {
    const attemptId = "att-coverage";
    const raw = createMigratedTestD1();
    const evidence = evidenceOf({
      result: {
        ...evidenceOf().result!,
        coverage: {
          seatsTotal: 3,
          seatsCompleted: 1,
          stoppedReason: "cap",
          unreviewed: [
            { seat: "seat-alpha", scope: '["src/a.ts","src/b.ts"]', reason: "cap" },
            { seat: "seat-beta", scope: '["src/c.ts"]', reason: "cap" },
          ],
        },
      },
    });
    const run: MarkedRun = { kind: "ran", stdout: "{}", stderr: "", exitCode: 0, evidence };
    const observed = observeSandbox(handleOf({ runMarked: async () => run }), {
      attemptId,
      progress: progressOf(),
    });

    await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [] });

    const [summary] = only(await persisted(raw, attemptId), "runner_result");
    expect(summary!.data).toMatchObject({
      coverage: {
        seatsTotal: 3,
        seatsCompleted: 1,
        stoppedReason: "cap",
        unreviewed: [
          { seat: "seat-alpha", scope: '["src/a.ts","src/b.ts"]', reason: "cap" },
          { seat: "seat-beta", scope: '["src/c.ts"]', reason: "cap" },
        ],
      },
      omission_complete: true,
    });
    expect(summary!.data.truncated).toBeUndefined();
  });
});

describe("observer timestamps", () => {
  test("a sandbox fact keeps its enqueue time and reads before the completion issued next, even when committed after it", async () => {
    const attemptId = "att-enqueue-order";
    const raw = createMigratedTestD1();
    let commandTs = 0;
    let completionTs = 0;
    await withFrozenClock(async () => {
      releaseAttemptEventClock(attemptId);
      const observed = observeSandbox(
        handleOf({ runCommand: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }) }),
        { attemptId, progress: progressOf() },
      );
      await observed.runCommand(shellCommand("git status"));
      const batches = drainSandboxDiagnostics(attemptId);
      const first = batches[0]![0]!;
      commandTs = typeof first.ts_ms === "number" ? first.ts_ms : -1;

      // The Workflow completion is submitted next WITHOUT advancing the wall
      // clock: the shared logical clock issues the very next millisecond. Its
      // row is committed FIRST and the sandbox batch afterwards.
      completionTs = nextAttemptEventMs(attemptId);
      expect(completionTs).toBe(commandTs + 1);
      expect(completionTs).toBe(Date.now() + 1);
      await appendAttemptEvents(raw, [
        {
          source: "workflow",
          event: "workflow_step_completed",
          attempt_id: attemptId,
          workflow_instance: attemptId,
          data: { step: "review", step_attempt: 1 },
          ts_ms: completionTs,
        },
      ]);
      for (const batch of batches) await appendAttemptEvents(raw, batch);
    });

    const events = await readAttemptEvents(raw, attemptId);
    expect(events.map((event) => event.event)).toEqual(["sandbox_command_finished", "workflow_step_completed"]);
    expect(events[0]!.ts).toBe(new Date(commandTs).toISOString());
    expect(events[1]!.ts).toBe(new Date(completionTs).toISOString());
  });

  test("a milestone's envelope time is the Worker enqueue instant and its evidence time is data", async () => {
    await withFrozenClock(async (clock) => {
      const attemptId = "att-milestone-ts";
      const raw = createMigratedTestD1();
      const run: MarkedRun = {
        kind: "ran",
        stdout: "{}",
        stderr: "",
        exitCode: 0,
        evidence: evidenceOf(),
      };
      const observed = observeSandbox(handleOf({ runMarked: async () => run }), {
        attemptId,
        progress: progressOf(),
      });

      const enqueuedAt = clock.now;
      await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [] });

      const milestones = only(await persisted(raw, attemptId), "runner_milestone");
      const enqueued = new Date(enqueuedAt).toISOString();
      expect(milestones.map((event) => event.ts)).toEqual([enqueued, enqueued]);
      expect(milestones.map((event) => event.data.runner_ts_ms)).toEqual([1, 2]);
    });
  });

  test("a skewed container clock cannot reorder a milestone before its step or enqueue", async () => {
    const attemptId = "att-milestone-skew";
    const raw = createMigratedTestD1();
    await withFrozenClock(async (clock) => {
      const skewed = clock.now + 10 * 24 * 60 * 60 * 1000;
      const evidence = evidenceOf({
        milestones: [{ ts_ms: skewed, runner_event: "review_stage", line: '{"event":"review_stage","stage":"seats"}' }],
      });
      const run: MarkedRun = { kind: "ran", stdout: "{}", stderr: "", exitCode: 0, evidence };
      const observed = observeSandbox(handleOf({ runMarked: async () => run }), {
        attemptId,
        progress: progressOf(),
      });

      // The Workflow step that wraps the command is enqueued BEFORE it.
      await appendAttemptEvents(raw, [
        {
          source: "workflow",
          event: "workflow_step_started",
          attempt_id: attemptId,
          workflow_instance: attemptId,
          data: { step: "review", step_attempt: 1 },
          ts_ms: clock.now - 500,
        },
      ]);
      const enqueuedAt = clock.now;
      await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [] });
      for (const batch of drainSandboxDiagnostics(attemptId)) await appendAttemptEvents(raw, batch);

      const events = await readAttemptEvents(raw, attemptId);
      const stepIndex = events.findIndex((event) => event.event === "workflow_step_started");
      const milestoneIndex = events.findIndex((event) => event.event === "runner_milestone");
      expect(stepIndex).toBeGreaterThanOrEqual(0);
      expect(milestoneIndex).toBeGreaterThan(stepIndex);
      expect(events[milestoneIndex]!.ts).toBe(new Date(enqueuedAt).toISOString());
      expect(events[milestoneIndex]!.data.runner_ts_ms).toBe(skewed);
    });
  });
});
