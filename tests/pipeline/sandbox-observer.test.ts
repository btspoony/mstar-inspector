import { describe, expect, spyOn, test } from "bun:test";
import { createMigratedTestD1 } from "../store/helpers";
import { readAttemptEvents } from "../../src/store/attempt-log-store";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import type { AttemptEventEnvelope } from "../../src/contracts/log-event";
import type { ExecStreamEvidence, MarkedRun, ReviewSandbox } from "../../src/pipeline/sandbox";
import type { ReviewAttemptProgress } from "../../src/pipeline/review-attempt";
import "../helpers/cloudflare-workers-mock";

// The module mock must be registered before `cloudflare:workers` resolves, so
// these load dynamically exactly as `sandbox.test.ts` does (test-only seam).
const { observeSandbox, flushSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
const { shellCommand } = await import("../../src/pipeline/sandbox");

const ATTEMPT = "attempt-observer";
const MARKER = "mstar.review-attempt/v1:attempt-observer\n";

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
    destroyMarked: async () => "destroyed",
    destroy: async () => {},
    ...overrides,
  };
}

type Counted = { db: D1Like; batches: () => number };

function countingDb(db: D1Like): Counted {
  let batches = 0;
  return {
    db: {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        batches += 1;
        return db.batch(statements);
      },
    },
    batches: () => batches,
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
      sha256: "a".repeat(64),
      exit_code: 0,
      omitted: ["applied_model"],
    },
    ...overrides,
  };
}

async function settled(db: D1Like): Promise<AttemptEventEnvelope[]> {
  await flushSandboxDiagnostics(ATTEMPT);
  return readAttemptEvents(db, ATTEMPT);
}

function only(events: AttemptEventEnvelope[], name: string): AttemptEventEnvelope[] {
  return events.filter((event) => event.event === name);
}

describe("observeSandbox transparency", () => {
  test("a proxied runCommand returns the same result and stores one command event with byte counts and tails", async () => {
    const raw = createMigratedTestD1();
    const counted = countingDb(raw);
    const returned = { stdout: "diff --git a\n+b\n", stderr: "warning\n", exitCode: 0 };
    const handle = handleOf({ runCommand: async () => returned });
    const observed = observeSandbox(handle, {
      attemptId: ATTEMPT,
      progress: progressOf(),
      db: counted.db,
    });

    const result = await observed.runCommand(shellCommand("git diff"), { cwd: "/workspace" });

    expect(result).toBe(returned);
    const events = await settled(counted.db);
    expect(counted.batches()).toBe(1);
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
    const raw = createMigratedTestD1();
    const failure = new Error("container not running");
    const observed = observeSandbox(handleOf({ runCommand: async () => Promise.reject(failure) }), {
      attemptId: ATTEMPT,
      progress: progressOf(),
      db: raw,
    });

    let caught: unknown;
    try {
      await observed.runCommand(shellCommand("git fetch"));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(failure);
    const [command] = only(await settled(raw), "sandbox_command_finished");
    expect(command!.data).toMatchObject({ method: "run_command", result: "threw", cause: "container not running" });
  });

  test("destroyMarked and destroy are forwarded and record nothing", async () => {
    const raw = createMigratedTestD1();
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
      { attemptId: ATTEMPT, progress: progressOf(), db: raw },
    );

    expect(await observed.destroyMarked(MARKER, { kind: "retained" })).toBe("stopped");
    await observed.destroy();

    expect(calls).toEqual(["destroyMarked", "destroy"]);
    expect(await settled(raw)).toEqual([]);
  });

  test("revoke stays absent when the handle has none and is forwarded when it has one", async () => {
    const raw = createMigratedTestD1();
    const observed = observeSandbox(handleOf(), { attemptId: ATTEMPT, progress: progressOf(), db: raw });
    expect(observed.revoke).toBeUndefined();

    const revoked = observeSandbox(
      handleOf({ revoke: async () => ({ revoked: true, running: false }) }),
      { attemptId: ATTEMPT, progress: progressOf(), db: raw },
    );
    expect(await revoked.revoke?.()).toEqual({ revoked: true, running: false });
  });

  test("a stalled event write cannot delay or change a command", async () => {
    const stalledAttempt = "attempt-observer-stalled";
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
      attemptId: stalledAttempt,
      progress: progressOf(),
      db: stalled,
    });

    const started = Date.now();
    const result = await observed.runCommand(shellCommand("git status"));

    expect(result).toBe(returned);
    expect(Date.now() - started).toBeLessThan(250);
    await flushSandboxDiagnostics(stalledAttempt, 20);
  });

  test("a diagnostic construction failure leaves the command result and error identity intact", async () => {
    const raw = createMigratedTestD1();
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
      { attemptId: ATTEMPT, progress, db: raw },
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
    const paid = observeSandbox(handleOf({ runMarked: async () => run }), {
      attemptId: ATTEMPT,
      progress,
      db: raw,
    });
    expect(
      await paid.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId: ATTEMPT, redact: [] }),
    ).toBe(run);
    expect(await settled(raw)).toEqual([]);
  });

  test("a stalled diagnostic never replaces a successful buffered JSON result", async () => {
    const raw = createMigratedTestD1();
    // A deeply nested one-line document makes the recursive sanitizer throw;
    // with secrets present it must still not escape as a command failure.
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
    const returned = { stdout: "", stderr: `${deep}\n`, exitCode: 0 };
    const observed = observeSandbox(handleOf({ runCommand: async () => returned }), {
      attemptId: ATTEMPT,
      progress: progressOf(["deep-secret-9f3a2b"]),
      db: raw,
    });

    expect(await observed.runCommand(shellCommand("cat deep.json"))).toBe(returned);
    await settled(raw);
  });
});

describe("observeSandbox paid exec evidence", () => {
  test("a runMarked with evidence stores one command event, one output per stream, milestones, notices, facts and the result", async () => {
    const raw = createMigratedTestD1();
    const counted = countingDb(raw);
    const evidence = evidenceOf();
    const run: MarkedRun = { kind: "ran", stdout: "{}", stderr: "tail\n", exitCode: 0, evidence };
    const observed = observeSandbox(handleOf({ runMarked: async () => run }), {
      attemptId: ATTEMPT,
      progress: progressOf(),
      db: counted.db,
    });

    const result = await observed.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { cwd: "/workspace", env: { PROVIDER_KEY: "unshaped-secret-9f3a2b" } },
      { attemptId: ATTEMPT, redact: [] },
    );

    expect(result).toBe(run);
    const events = await settled(counted.db);
    expect(counted.batches()).toBe(1);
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
      exit_code: 0,
    });
    expect(only(events, "sandbox_output").map((event) => event.data.truncated)).toEqual([false, false]);
    expect(JSON.stringify(events)).not.toContain("unshaped-secret-9f3a2b");
  });

  test("a runMarked without evidence stores the command event only", async () => {
    const raw = createMigratedTestD1();
    const observed = observeSandbox(
      handleOf({ runMarked: async () => ({ kind: "reply-lost", cause: "socket closed" }) }),
      { attemptId: ATTEMPT, progress: progressOf(), db: raw },
    );

    const result = await observed.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: ATTEMPT, redact: [] },
    );

    expect(result).toEqual({ kind: "reply-lost", cause: "socket closed" });
    const events = await settled(raw);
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
    const raw = createMigratedTestD1();
    const observed = observeSandbox(
      handleOf({ runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }) }),
      { attemptId: ATTEMPT, progress: progressOf(["ghs_exact_secret_1234"]), db: raw },
    );

    await observed.runCommand(shellCommand("git fetch"), {
      cwd: "/workspace",
      env: {
        GITHUB_TOKEN: "ghs_exact_secret_1234",
        REVIEW_PROVIDER_KEY: "provider-secret-abcd",
      },
    });

    const [command] = only(await settled(raw), "sandbox_command_finished");
    expect(command!.data.env_keys).toEqual(["GITHUB_TOKEN", "REVIEW_PROVIDER_KEY"]);
    expect(JSON.stringify(command)).not.toContain("ghs_exact_secret_1234");
    expect(JSON.stringify(command)).not.toContain("provider-secret-abcd");
  });

  test("a secret in a JSON stderr line and a raw secret in stdout do not survive in the tails", async () => {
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
      { attemptId: ATTEMPT, progress: progressOf([secret]), db: raw },
    );

    await observed.runCommand(shellCommand("git fetch"));

    const [command] = only(await settled(raw), "sandbox_command_finished");
    expect(command!.data.stdout_tail).toBe("plain output token [REDACTED]\n");
    expect(command!.data.stderr_tail).not.toContain(secret);
    expect(JSON.stringify(command)).not.toContain(secret);
  });

  test("an escaped credential used as a JSON object key is redacted before it is stored", async () => {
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
      { attemptId: ATTEMPT, progress: progressOf([secret]), db: raw },
    );

    await observed.runCommand(shellCommand("git fetch"));

    const [command] = only(await settled(raw), "sandbox_command_finished");
    const stored = String(command!.data.stderr_tail);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(stored).toContain("[REDACTED]");
  });

  test("stream metadata comes from kept original bytes, clamped to the total", async () => {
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
      attemptId: ATTEMPT,
      progress: progressOf(),
      db: raw,
    });

    await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId: ATTEMPT, redact: [] });

    const outputs = only(await settled(raw), "sandbox_output");
    const stdout = outputs.find((event) => event.data.stream === "stdout")!;
    const stderr = outputs.find((event) => event.data.stream === "stderr")!;
    expect(stdout.data).toMatchObject({ bytes_total: 100, bytes_kept: 40, truncated: true });
    expect(stderr.data).toMatchObject({ bytes_total: 50, bytes_kept: 50, truncated: false });
  });

  test("ordinary seat coverage survives persistence with its scope", async () => {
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
      attemptId: ATTEMPT,
      progress: progressOf(),
      db: raw,
    });

    await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId: ATTEMPT, redact: [] });

    const [summary] = only(await settled(raw), "runner_result");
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
    });
    expect(summary!.data.truncated).toBeUndefined();
  });

  test("a failing appendAttemptEvents leaves the returned result and the thrown error unchanged", async () => {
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
        { attemptId: ATTEMPT, progress: progressOf(), db: broken },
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
      const paid = observeSandbox(handleOf({ runMarked: async () => run }), {
        attemptId: ATTEMPT,
        progress: progressOf(),
        db: broken,
      });
      expect(
        await paid.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId: ATTEMPT, redact: [] }),
      ).toBe(run);
      await flushSandboxDiagnostics(ATTEMPT);
    } finally {
      warn.mockRestore();
    }
  });
});
