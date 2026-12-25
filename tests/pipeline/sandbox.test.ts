
import { describe, expect, jest, mock, spyOn, test, type Mock } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFrozenClock } from "../helpers/clock";
import { createMigratedTestD1, syncSplitPair, type TestD1 } from "../store/helpers";
import { appendAttemptEvents, readAttemptEvents } from "../../src/store/attempt-log-store";
import type { ExecOutput } from "@cloudflare/workers-types";

type FakeContainer = {
  readonly running: boolean;
  images: Record<string, string>;
  start: Mock<(opts: Record<string, unknown>) => void>;
  setInactivityTimeout: Mock<(ms: number) => Promise<void>>;
  interceptOutboundHttps: Mock<(addr: string, binding: unknown) => Promise<void>>;
  exec: Mock<
    (
      cmd: string[],
      opts?: unknown,
    ) => Promise<{ output: () => Promise<ExecOutput>; stdin?: WritableStream | null }>
  >;
  destroy: Mock<() => Promise<void>>;
  signal: Mock<(...args: unknown[]) => unknown>;
  monitor: Mock<(...args: unknown[]) => unknown>;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(text: string): ArrayBuffer {
  return encoder.encode(text).buffer as ArrayBuffer;
}

const startCalls: Array<Record<string, unknown>> = [];
const inactivityCalls: number[] = [];
const interceptCalls: Array<{ addr: string; binding: unknown }> = [];
const containerEvents: string[] = [];
const execCalls: Array<{ cmd: string[]; opts?: unknown }> = [];
const destroyCalls: string[] = [];
let execResult: { stdout: ArrayBuffer; stderr: ArrayBuffer; exitCode: number } = {
  stdout: new ArrayBuffer(0),
  stderr: new ArrayBuffer(0),
  exitCode: 0,
};
let containerRunning = false;
/** The fake incarnation disk: gone whenever the container stops. */
let markerBytes: string | null = null;
let execError: Error | undefined;
let destroyError: Error | undefined;
let execStdin: "reader" | "error-on-write" | "gated-write" | "delayed-write" | undefined;
let execStdinBytes = "";
let execStdinEof = false;
let stdinEvents: string[] = [];
/** The chunks the sandbox-shim file write received. */
let shimWriteChunks: Uint8Array[] = [];
/** The fake container's file system: what each shim write finally delivered. */
let shimFiles: Map<string, Uint8Array> = new Map();
/** A stalled transport: the chunk lands only when this resolves. */
let shimWriteGate: Promise<void> | undefined;
/** A fault the shim/transport throws before any byte lands. */
let shimWriteError: Error | undefined;
let stdinWriteSawDrain = false;
let drainStarted = false;
let openWriteGate: () => void = () => {};

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function makeContainer(): FakeContainer {
  return {
    get running() {
      return containerRunning;
    },
    images: { sandbox: "registry.example/review-sandbox@sha256:abc" },
    start: mock((opts: Record<string, unknown>) => {
      startCalls.push(opts);
      containerEvents.push("start");
      containerRunning = true;
    }),
    setInactivityTimeout: mock(async (ms: number) => {
      inactivityCalls.push(ms);
    }),
    interceptOutboundHttps: mock(async (addr: string, binding: unknown) => {
      interceptCalls.push({ addr, binding });
      containerEvents.push("intercept");
    }),
    exec: mock(async (cmd: string[], opts?: unknown) => {
      execCalls.push({ cmd, opts });
      if (execError) throw execError;
      if (isShimWrite(cmd)) {
        if (shimWriteError !== undefined) throw shimWriteError;
        const path = shimWritePath(cmd);
        const chunks: Uint8Array[] = [];
        return fakeShimWriteProcess(
          (chunk) => {
            chunks.push(chunk);
            shimWriteChunks.push(chunk);
            shimFiles.set(path, concatChunks(chunks));
          },
          shimWriteGate === undefined ? undefined : { gate: shimWriteGate },
        ) as never;
      }
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) {
        if (line.includes("printf")) {
          markerBytes = (opts as { env?: Record<string, string> } | undefined)?.env?.["MSTAR_ATTEMPT_MARKER"] ?? "";
          return { output: async () => ({ stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0), exitCode: 0 }), stdin: null };
        }
        return markerBytes === null
          ? { output: async () => ({ stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0), exitCode: 3 }), stdin: null }
          : { output: async () => ({ stdout: bytes(markerBytes!), stderr: new ArrayBuffer(0), exitCode: 0 }), stdin: null };
      }
      if (execStdin === undefined) return { output: async () => execResult, stdin: null };
      const chunks: Uint8Array[] = [];
      let eof = false;
      const { promise: closed, resolve: onClose } = Promise.withResolvers<void>();
      const { promise: drained, resolve: onDrain } = Promise.withResolvers<void>();
      const { promise: writeGate, resolve: onWriteGate } = Promise.withResolvers<void>();
      openWriteGate = () => onWriteGate();
      drainStarted = false;
      const record = () => {
        execStdinBytes = decoder.decode(concatChunks(chunks));
        execStdinEof = eof;
      };
      const stream = new WritableStream<Uint8Array>({
        write(chunk) {
          if (execStdin === "error-on-write") {
            onClose();
            throw new Error("EPIPE");
          }
          stdinWriteSawDrain = drainStarted;
          stdinEvents.push("write");
          chunks.push(chunk);
          if (execStdin === "delayed-write") {
            return writeGate.then(() => {
              stdinEvents.push("write-settled");
            });
          }
          if (execStdin === "gated-write") {
            return Promise.race([drained, Bun.sleep(150)]).then(() => {
              stdinEvents.push("write-settled");
            });
          }
        },
        close() {
          eof = true;
          stdinEvents.push("close");
          record();
          onClose();
        },
        abort() {
          eof = true;
          stdinEvents.push("close");
          record();
          onClose();
        },
      });
      return {
        stdin: stream,
        output: async () => {
          drainStarted = true;
          onDrain();
          if (execStdin === "reader") await closed;
          return execResult;
        },
      };
    }),
    destroy: mock(async () => {
      destroyCalls.push("container");
      if (destroyError) throw destroyError;
      containerRunning = false;
      markerBytes = null;
    }),
    signal: mock((..._args: unknown[]) => undefined),
    monitor: mock((..._args: unknown[]) => undefined),
  };
}


import "../helpers/cloudflare-workers-mock";

const {
  SandboxV1,
  getSandbox,
  EXEC_DEADLINE_WRAPPER,
  EXEC_PROBE_DEADLINE_WRAPPER,
  PROCESS_EVIDENCE_WRAPPER,
  PROCESS_LIVENESS_WRAPPER,
  PROCESS_LOG_MAX_BYTES,
  PROCESS_PROBE_WRAPPER,
  PROCESS_TAIL_MAX_BYTES,
  parseProbe,
  EXEC_DEADLINE_REFUSED_SENTINEL,
  DEFAULT_EXEC_TIMEOUT_MS,
  MAX_EXEC_COMMAND_BYTES,
  MAX_EXEC_ENV_VALUE_BYTES,
  MAX_EXEC_STDIN_BYTES,
  MAX_RUNNER_INPUT_FILE_BYTES,
  shellCommand,
  ContainerNotRunningError,
  boundResultSummary,
} = await import("../../src/pipeline/sandbox");
const { observeSandbox, drainSandboxDiagnostics } = await import("../../src/pipeline/sandbox-observer");
// Dynamic import: the cloudflare:workers mock above must register first.
const { LLM_PROXY_CALLS_KEY, LLM_PROXY_RECORD_KEY } = await import("../../src/worker/llm-proxy");
const { LLM_PROXY_HOST } = await import("../../packages/shared/src/provider-auth");
const { mintCapabilityToken } = await import("../../packages/shared/src/capability-token");
const { createAppConfigStore, providerKeyId } = await import("../../src/dashboard/app-config-store");
const { fakeShimWriteProcess, isShimWrite, shimWritePath } = await import("../helpers/sandbox-shim");
// The launcher's result cap is shared with the recovery read, so it lives beside
// the audited in-image reads (./gitops) rather than in the container module.
const {
  BOUNDED_READ_ABSENT_FLAG,
  PROCESS_DIR_ROOT,
  PROCESS_RESULT_MAX_BYTES,
  preemptSignalCommand,
  processResultReadCommand,
} = await import("../../src/pipeline/gitops");
import type { ResultSummary, ReviewSandbox } from "../../src/pipeline/sandbox";
import type { CapabilityRecord } from "../../packages/shared/src/capability-token";
import { parseReviewOutput } from "../../src/review/schema";
import type { ReviewOutput } from "../../src/review/schema";

const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
const MARKER = "mstar.review-attempt/v1:abc\n";

/**
 * The observation double a `ReviewSandbox` literal answers: this slot has no
 * process evidence. Observation behaviour is asserted against the real DO.
 */
const NO_OBSERVATION: ReviewSandbox["observeProcess"] = async () => ({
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

/** Default: a slot that is already running — `runCommand` never starts one. */
function makeDo(running = true): { sandbox: ReviewSandbox; container: FakeContainer } {
  containerRunning = running;
  const container = makeContainer();
  const ctx = {
    container,
    storage: { get: async () => undefined, put: async () => {} },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
  };
  const sandbox = new SandboxV1(ctx as never, {}) as unknown as ReviewSandbox;
  return { sandbox, container };
}

function reset() {
  startCalls.length = 0;
  inactivityCalls.length = 0;
  interceptCalls.length = 0;
  containerEvents.length = 0;
  execCalls.length = 0;
  destroyCalls.length = 0;
  execResult = { stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0), exitCode: 0 };
  markerBytes = null;
  execError = undefined;
  destroyError = undefined;
  execStdin = undefined;
  execStdinBytes = "";
  execStdinEof = false;
  stdinEvents = [];
  shimWriteChunks = [];
  shimFiles = new Map();
  shimWriteGate = undefined;
  shimWriteError = undefined;
  stdinWriteSawDrain = false;
  drainStarted = false;
  openWriteGate = () => {};
}

describe("SandboxV1 Durable Object", () => {
  test("provision starts a stopped slot once, keeps the basic instance, internet on, and bounds the idle lifetime", async () => {
    reset();
    const { sandbox } = makeDo(false);
    const deadlineEpochMs = Date.now() + 120_000;

    expect(await sandbox.provision(MARKER, { deadlineEpochMs })).toEqual({ kind: "provisioned" });

    expect(startCalls).toEqual([
      {
        image: "registry.example/review-sandbox@sha256:abc",
        instance: "basic",
        enableInternet: true,
      },
    ]);
    expect(inactivityCalls).toEqual([INACTIVITY_TIMEOUT_MS]);
    expect(INACTIVITY_TIMEOUT_MS).toBeGreaterThan(14 * 60 * 1000);
    // the marker write happened, and the read-back proves the slot carries it
    expect(execCalls.some((call) => (call.cmd[call.cmd.length - 1] ?? "").includes("printf"))).toBe(true);
    expect(execCalls[execCalls.length - 1]!.cmd.join(" ")).toContain("cat --");
    expect(markerBytes).toBe(MARKER);
  });

  test("provision on a running slot with the matching marker writes nothing", async () => {
    reset();
    markerBytes = MARKER;
    const { sandbox } = makeDo(true);

    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 })).toEqual({
      kind: "provisioned",
    });

    // One read to decide, one read to prove what the slot now carries.
    expect(execCalls.map((call) => call.cmd[call.cmd.length - 1])).toEqual([
      `[ -f '/tmp/mstar-review-attempt' ] || exit 3; cat -- '/tmp/mstar-review-attempt'`,
      `[ -f '/tmp/mstar-review-attempt' ] || exit 3; cat -- '/tmp/mstar-review-attempt'`,
    ]);
    expect(startCalls).toEqual([]);
  });

  test("provision on a running slot with a foreign marker rewrites it (never repairs by leaving it)", async () => {
    reset();
    markerBytes = "mstar.review-attempt/v1:someone-else\n";
    const { sandbox } = makeDo(true);

    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 })).toEqual({
      kind: "provisioned",
    });

    expect(markerBytes).toBe(MARKER);
    expect(startCalls).toEqual([]);
  });

  test("runMarked on a stopped slot answers not-running and starts NOTHING", async () => {
    reset();
    const { sandbox } = makeDo(false);

    expect(await sandbox.runMarked(MARKER, shellCommand("cat result.json"))).toEqual({ kind: "not-running" });
    expect(startCalls).toEqual([]);
    expect(execCalls).toEqual([]);
  });

  test("an exec whose dispatch never answers is a LOST REPLY, never 'nothing ran'", async () => {
    // A dispatched exec may have run even when its answer never arrives. The
    // pre-exec refusal guard needs a deadline past KILL_GRACE_MS, so this case
    // costs that grace and no more.
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    let dispatched = 0;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) {
        return { stdin: null, output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }) };
      }
      dispatched += 1;
      return Promise.withResolvers<{ output: () => Promise<ExecOutput>; stdin: null }>().promise;
    });

    const started = Date.now();
    const read = await sandbox.runMarked(MARKER, shellCommand("true"), {
      // KILL_GRACE_MS is 5 s; the pre-exec guard refuses anything closer.
      // The mock exec never resolves, so the wait stays bounded by the deadline.
      deadlineEpochMs: started + 5_000 + 2_000,
    });

    expect(dispatched).toBe(1);
    // The classification is unchanged, and the timer is now distinguishable
    // from a thrown fault: its own bounded cause names WHICH bound expired.
    expect(read.kind).toBe("reply-lost");
    if (read.kind !== "reply-lost") throw new Error("unreachable");
    expect(read.cause).toMatch(
      /^Error: the host timer expired before the exec dispatch answered \(after \d+ms\)$/,
    );
  }, 15_000);

  test("an exec whose output misses the host timer carries the drain cause", async () => {
    // The second timer path: the command demonstrably ran, so only its reply
    // (the drained output) missed the bound. It must not read like a dispatch
    // timeout — the two are different incidents on the same row.
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin: null,
        output: () => Promise.withResolvers<ExecOutput>().promise,
      };
    });

    const started = Date.now();
    const read = await sandbox.runMarked(MARKER, shellCommand("true"), {
      // The pre-exec guard needs KILL_GRACE_MS of real time left at entry AND
      // after the marker read; the drain bound is then deadline + the same
      // grace. That slack matches the sibling lost-reply test, so a scheduling
      // stall on a loaded runner cannot turn this into `deadline-spent` and
      // silently drop the drain-cause coverage.
      deadlineEpochMs: started + 5_000 + 2_000,
    });

    expect(read.kind).toBe("reply-lost");
    if (read.kind !== "reply-lost") throw new Error("unreachable");
    expect(read.cause).toMatch(
      /^Error: the host timer expired while the exec output was being drained \(after \d+ms\)$/,
    );
  }, 20_000);

  test("a host timer keeps its own sentence even when the exec stdin cannot be proven", async () => {
    // The stdin walk is bounded (nodes/depth), so a big document leaves a set
    // whose values nobody can name — every message built from it has to degrade.
    // The timer sentence is this file's own constant and must NOT degrade with
    // it: it is the only thing that says WHICH bound expired.
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) {
        return { stdin: null, output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }) };
      }
      return Promise.withResolvers<{ output: () => Promise<ExecOutput>; stdin: null }>().promise;
    });

    // 2 500 leaves: past STDIN_WALK_NODES, so the collection is incomplete.
    const overBoundStdin = JSON.stringify({ leaves: Array.from({ length: 2_500 }, (_, index) => `v${index}`) });
    const started = Date.now();
    const read = await sandbox.runMarked(MARKER, shellCommand("true"), {
      stdin: overBoundStdin,
      deadlineEpochMs: started + 5_000 + 2_000,
    });

    expect(read.kind).toBe("reply-lost");
    if (read.kind !== "reply-lost") throw new Error("unreachable");
    expect(read.cause).toMatch(
      /^Error: the host timer expired before the exec dispatch answered \(after \d+ms\)$/,
    );
  }, 15_000);

  test("a throwing exec carries a bounded cause and the reply-lost classification is unchanged", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        throw new Error("platform socket closed: ghs_abc123def456");
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("bun run 'x' --token argv-secret"), {
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      // Name, message and elapsed time only; the secret shape is redacted.
      expect(read.cause).toBe("Error: platform socket closed: [REDACTED] (after 1200ms)");
      // Neither the command text nor a stack frame may ride along.
      expect(read.cause).not.toContain("argv-secret");
      expect(read.cause).not.toContain("\n");
      expect(read.cause!.length).toBeLessThanOrEqual(300);
    });
  });

  test("an exception echoing the command or an unprefixed credential never reaches the cause", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      const command = "bun run 'x' --token argv-secret";
      const credential = "unprefixed-custom-credential-9f3a";
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        throw new Error(`exec failed: ${command} (key ${credential})`);
      });

      const read = await sandbox.runMarked(MARKER, shellCommand(command), {
        env: { REVIEW_API_KEY: credential },
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      // The message survives only as far as it can be proven safe.
      expect(read.cause).toContain("exec failed:");
      expect(read.cause).toContain("[REDACTED]");
      expect(read.cause).toContain("(after 1200ms)");
      expect(read.cause).not.toContain(command);
      expect(read.cause).not.toContain("argv-secret");
      expect(read.cause).not.toContain(credential);
    });
  });

  test("a message longer than the bound keeps the elapsed measurement", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        throw new Error(`platform fault ${"z".repeat(900)}`);
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("true"), {
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause!.length).toBeLessThanOrEqual(300);
      // The suffix is reserved before truncation, so the measurement always survives.
      expect(read.cause!.endsWith("(after 1200ms)")).toBe(true);
    });
  });

  test("an error with nothing safe to say degrades to its class and elapsed time", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        throw new TypeError("");
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("true"), {
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toBe("TypeError (after 1200ms)");
    });
  });

  test("an argument that was quoted in the command is removed even when the error reports it unquoted", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        // The platform reports the ARGUMENT, without the shell quoting.
        throw new Error("exec failed: acme-internal-slug-42 rejected");
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("gh repo view 'acme-internal-slug-42'"), {
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toContain("exec failed:");
      expect(read.cause).toContain("[REDACTED]");
      expect(read.cause).not.toContain("acme-internal-slug-42");
    });
  });

  test("a payload that outgrows the stdin walk degrades the whole message instead of partially cleaning it", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      const deep = (depth: number): unknown =>
        depth === 0 ? { key: "deep-credential-abc123" } : { nested: deep(depth - 1) };
      // Deeper than the walk's own bound: the credential leaf is never reached.
      const stdin = JSON.stringify(deep(12));
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        throw new Error("exec failed: deep-credential-abc123");
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("bun run runner.ts"), {
        stdin,
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      // Nothing about that message is proven, so none of it is emitted.
      expect(read.cause).toBe("Error (after 1200ms)");
    });
  });

  test("a multi-line message keeps its first line and drops the stack frames", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        throw new Error("runner rpc refused\n    at exec (sandbox.ts:1:1)\n    at run (worker.ts:2:2)");
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("bun run runner.ts"), {
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toBe("Error: runner rpc refused (after 1200ms)");
      expect(read.cause).not.toContain("sandbox.ts");
      expect(read.cause).not.toContain("\n");
    });
  });

  test("an error name outside the fixed vocabulary degrades to Error instead of being echoed", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        const err = new Error("exec failed");
        err.name = "Leak: secret-token-abc123";
        throw err;
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("bun run runner.ts"), {
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toBe("Error: exec failed (after 1200ms)");
      expect(read.cause).not.toContain("secret-token-abc123");
    });
  });

  test("an error name that IS a collected credential degrades to Error", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      const credential = "providerkey9a1fbc";
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        // Pattern-clean, so the character check alone would echo it.
        const err = new Error("exec failed");
        err.name = credential;
        throw err;
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("bun run runner.ts"), {
        env: { REVIEW_API_KEY: credential },
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toBe("Error: exec failed (after 1200ms)");
      expect(read.cause).not.toContain(credential);
    });
  });

  test("an unparsed stdin payload degrades BOTH the message and the error name", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox, container } = makeDo(true);
      const credential = "providerkey9a1fbc";
      // Not JSON, not base64: no parser can name its sensitive values, and a
      // delimiter split would collect `providerkey9a1fbc#comment` instead.
      const stdin = `apikey=${credential}#comment`;
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
          return {
            stdin: null,
            output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
          };
        }
        clock.now += 1_200;
        // The rejection reports the credential ALONE, and names itself after it.
        const err = new Error(`exec failed: ${credential}`);
        err.name = credential;
        throw err;
      });

      const read = await sandbox.runMarked(MARKER, shellCommand("bun run runner.ts"), {
        stdin,
        deadlineEpochMs: clock.now + 60_000,
      });

      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      // Unprovable payload: neither the name nor any of the message survives.
      expect(read.cause).toBe("Error (after 1200ms)");
      expect(read.cause).not.toContain(credential);
    });
  });

  test("a marker write that never resolves answers unavailable AT the caller's deadline, not after a fixed wait", async () => {
    reset();
    const { sandbox, container } = makeDo(false);
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      return { stdin: null, output: () => Promise.withResolvers<ExecOutput>().promise };
    });

    const started = Date.now();
    const result = await sandbox.provision(MARKER, { deadlineEpochMs: started + 50 });

    expect(result).toEqual({ kind: "unavailable" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("runCommand never starts a container: a stopped slot is a transient ContainerNotRunningError", async () => {
    reset();
    const { sandbox } = makeDo(false);

    await expect(sandbox.runCommand(shellCommand("echo hi"))).rejects.toBeInstanceOf(ContainerNotRunningError);
    expect(startCalls).toEqual([]);
    expect(execCalls).toEqual([]);
  });

  test("runCommand wraps the command string into the single /bin/sh sink under the default 600s bound", async () => {
    reset();
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("gh pr diff 1 --repo acme/widgets"), {
      env: { GH_TOKEN: "tok" },
      cwd: "/workspace/repo",
    });

    expect(execCalls).toEqual([
      {
        cmd: ["timeout", "--kill-after=5", "600", "/bin/sh", "-lc", "gh pr diff 1 --repo acme/widgets"],
        opts: { cwd: "/workspace/repo", env: { GH_TOKEN: "tok" } },
      },
    ]);
    expect(result).toEqual({ stdout: "", stderr: "", exitCode: 0 });
    expect(DEFAULT_EXEC_TIMEOUT_MS).toBe(600_000);
  });

  test("runCommand maps buffered byte output to strings and an explicit timeout wins (per-call override)", async () => {
    reset();
    execResult = {
      stdout: bytes("diff --git a/x b/x\n"),
      stderr: bytes("review mode: structured\n"),
      exitCode: 0,
    };
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("git status"), { timeout: 120_000 });

    expect(execCalls[0]!.cmd).toEqual(["timeout", "--kill-after=5", "120", "/bin/sh", "-lc", "git status"]);
    expect(result).toEqual({
      stdout: "diff --git a/x b/x\n",
      stderr: "review mode: structured\n",
      exitCode: 0,
    });
  });

  test("a restarted DO re-arms the inactivity timeout in its constructor when the container is already running", () => {
    reset();
    const { container } = makeDo(true);

    expect(inactivityCalls).toEqual([INACTIVITY_TIMEOUT_MS]);
    expect(startCalls).toEqual([]);
    expect(container.setInactivityTimeout).toHaveBeenCalledTimes(1);
  });

  test("constructor leaves a stopped container alone (provision starts it)", () => {
    reset();
    const { container } = makeDo(false);

    expect(inactivityCalls).toEqual([]);
    expect(container.setInactivityTimeout).toHaveBeenCalledTimes(0);
  });

  test("a missing container image key fails loud at provisioning (wrangler/DO drift, not a silent no-op)", async () => {
    reset();
    const container = { ...makeContainer(), images: {} };
    const ctx = {
    container,
    storage: { get: async () => undefined, put: async () => {} },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
  };
    containerRunning = false;
    const sandbox = new SandboxV1(ctx as never, {}) as unknown as ReviewSandbox;

    // Setup drift, not weather: `misconfigured` is terminal, never retried as
    // a transient `unavailable`.
    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 })).toEqual({
      kind: "misconfigured",
      reason: "image_missing",
    });
    expect(execCalls).toEqual([]);
  });

  test("a zero or negative explicit timeout is clamped to the 1 ms floor (never a disarming zero duration)", async () => {
    reset();
    const { sandbox } = makeDo();

    await sandbox.runCommand(shellCommand("gh pr view 1"), { timeout: 0 });
    await sandbox.runCommand(shellCommand("gh pr view 2"), { timeout: -5_000 });

    expect(execCalls.map((call) => call.cmd)).toEqual([
      ["timeout", "--kill-after=5", "0.001", "/bin/sh", "-lc", "gh pr view 1"],
      ["timeout", "--kill-after=5", "0.001", "/bin/sh", "-lc", "gh pr view 2"],
    ]);
  });

  test("a sub-second explicit timeout is forwarded exactly (fractional seconds, never rounded up)", async () => {
    reset();
    const { sandbox } = makeDo();

    await sandbox.runCommand(shellCommand("gh pr view 1"), { timeout: 250 });

    expect(execCalls[0]!.cmd).toEqual(["timeout", "--kill-after=5", "0.25", "/bin/sh", "-lc", "gh pr view 1"]);
  });

  test("a non-finite explicit timeout (NaN / Infinity) falls back to the default bound", async () => {
    reset();
    const { sandbox } = makeDo();

    await sandbox.runCommand(shellCommand("gh pr view 1"), { timeout: Number.NaN });
    await sandbox.runCommand(shellCommand("gh pr view 2"), { timeout: Number.POSITIVE_INFINITY });

    expect(execCalls.map((call) => call.cmd)).toEqual([
      ["timeout", "--kill-after=5", "600", "/bin/sh", "-lc", "gh pr view 1"],
      ["timeout", "--kill-after=5", "600", "/bin/sh", "-lc", "gh pr view 2"],
    ]);
    expect(DEFAULT_EXEC_TIMEOUT_MS / 1000).toBe(600);
  });

  test("a non-zero exit (timeout bound = 124) resolves normally — the caller decides retry/DLQ", async () => {
    reset();
    execResult = { stdout: new ArrayBuffer(0), stderr: bytes("Terminated\n"), exitCode: 124 };
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("sleep 9999"), { timeout: 5_000 });

    expect(execCalls[0]!.cmd).toEqual(["timeout", "--kill-after=5", "5", "/bin/sh", "-lc", "sleep 9999"]);
    expect(result).toEqual({ stdout: "", stderr: "Terminated\n", exitCode: 124 });
  });

  test("a command that exits 125 on its own is NOT a deadline refusal (no sentinel)", async () => {
    // `timeout` also exits 125 when it cannot run the command, and any command
    // may `exit 125`; only the wrapper's own sentinel marks the pre-exec refusal.
    reset();
    execResult = { stdout: new ArrayBuffer(0), stderr: bytes("my own 125\n"), exitCode: 125 };
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("exit 125"), { timeout: 5_000 });

    expect(result).toEqual({ stdout: "", stderr: "my own 125\n", exitCode: 125 });
  });

  test("the wrapper's own refusal (exit 125 WITH the sentinel) is a deadline-spent", async () => {
    reset();
    markerBytes = MARKER;
    containerRunning = true;
    execResult = {
      stdout: new ArrayBuffer(0),
      stderr: bytes(`${EXEC_DEADLINE_REFUSED_SENTINEL}\n`),
      exitCode: 125,
    };
    const { sandbox } = makeDo();

    const result = await sandbox.runMarked(MARKER, shellCommand("bun run x"), {
      deadlineEpochMs: Date.now() + 60_000,
    });

    expect(result).toEqual({ kind: "deadline-spent", remainingMs: 0 });
  });

  test("runCommand propagates container errors (caller decides retry/DLQ)", async () => {
    reset();
    execError = new Error("container unavailable");
    const { sandbox } = makeDo();

    await expect(sandbox.runCommand(shellCommand("gh pr diff 1"))).rejects.toThrow("container unavailable");
  });

  test("destroy delegates to the container destroy", async () => {
    reset();
    const { sandbox, container } = makeDo();

    await sandbox.destroy();

    expect(destroyCalls).toEqual(["container"]);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  test("destroy propagates container errors (evidence for the Verdict, not silent)", async () => {
    reset();
    destroyError = new Error("teardown hung");
    const { sandbox } = makeDo();

    await expect(sandbox.destroy()).rejects.toThrow("teardown hung");
  });

  test("a missing container binding fails loud (misconfigured wrangler, not a silent no-op)", async () => {
    reset();
    const sandbox = new SandboxV1(
      {
        storage: { get: async () => undefined, put: async () => {} },
        blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
      } as never,
      {},
    ) as unknown as ReviewSandbox;

    await expect(sandbox.runCommand(shellCommand("echo hi"))).rejects.toThrow(
      "container binding is not configured",
    );
  });

  type PaidProcessDouble = {
    stdin: null;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exitCode: Promise<number>;
    pid: number;
    kill: Mock<(signal?: number) => void>;
    output: () => Promise<never>;
  };

  function closedStream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  }

  function paidProcess(
    exitCode: Promise<number>,
    kill: Mock<(signal?: number) => void>,
    streams: { stdout?: ReadableStream<Uint8Array>; stderr?: ReadableStream<Uint8Array> } = {},
  ): PaidProcessDouble {
    return {
      stdin: null,
      stdout: streams.stdout ?? closedStream(),
      stderr: streams.stderr ?? closedStream(),
      exitCode,
      pid: 4242,
      kill,
      output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
    };
  }

  function bufferedAnswer(stdout: string, exitCode = 0) {
    return {
      stdin: null,
      output: async () => ({ stdout: bytes(stdout), stderr: new ArrayBuffer(0), exitCode }),
    };
  }

  test("runMarked releases the exclusive gate once the exec is open: observeProcess answers while the paid run drains", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const streamGate = Promise.withResolvers<void>();
    const exitCode = Promise.withResolvers<number>();
    const kill = mock((_signal?: number) => {});
    let probes = 0;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") {
        const open = () =>
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await streamGate.promise;
              controller.close();
            },
          });
        return paidProcess(exitCode.promise, kill, { stdout: open(), stderr: open() });
      }
      probes += 1;
      return bufferedAnswer("boot=boot-a\npid=4242\nstarted=1700000000000\nstate=running\n");
    });

    const pending = sandbox.runMarked(
      MARKER,
      shellCommand("bun run runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "attempt-1", redact: [] },
    );
    const observed = await sandbox.observeProcess(MARKER, "attempt-1", {
      deadlineEpochMs: Date.now() + 5_000,
    });
    expect(observed.state).toBe("running");
    expect(probes).toBe(1);
    expect(
      execCalls.some((call) => (call.cmd.at(-1) ?? "").includes("dir=/tmp/mstar-process/attempt-1;")),
    ).toBe(true);
    streamGate.resolve();
    exitCode.resolve(0);
    expect(await pending).toMatchObject({ kind: "ran", exitCode: 0 });
  });

  test("preempt with a live handle kills the exec with SIGTERM, awaits exit inside the grace, reads the token document and destroys the slot (mode exec-kill)", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const USAGE = '{"total":42}';
    const exitCode = Promise.withResolvers<number>();
    const kills: Array<number | undefined> = [];
    const kill = mock((signal?: number) => {
      kills.push(signal);
      if (signal === 15) exitCode.resolve(143);
    });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") return paidProcess(exitCode.promise, kill);
      if (line.includes("review-token-usage.json")) return bufferedAnswer(`${USAGE}\n0\n`);
      throw new Error(`unexpected command: ${line.slice(0, 60)}`);
    });

    const pending = sandbox.runMarked(
      MARKER,
      shellCommand("bun run runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "attempt-1", redact: [], launchNonce: "nonce-live-1" },
    );
    // The preempt gate entry is queued behind runMarked's openExec, so the
    // paid handle is active before the marker proof starts.
    const outcome = await sandbox.preempt!(MARKER, "attempt-1", { graceMs: 1_000 });

    expect(outcome).toEqual({
      kind: "preempted",
      mode: "exec-kill",
      exitCode: 143,
      launchNonce: "nonce-live-1",
      tokenUsage: USAGE,
    });
    expect(kills).toEqual([15]);
    expect(destroyCalls).toContain("container");
    expect(container.signal.mock.calls.length).toBe(0);
    expect(container.monitor.mock.calls.length).toBe(0);
    expect(await pending).toMatchObject({ kind: "ran", exitCode: 143 });
  });

  test("preempt with a live handle that ignores SIGTERM is force-killed after graceMs (mode forced-kill)", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const USAGE = '{"total":7}';
    const never = Promise.withResolvers<number>().promise;
    const kills: Array<number | undefined> = [];
    const kill = mock((signal?: number) => {
      kills.push(signal);
    });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") return paidProcess(never, kill);
      if (line.includes("review-token-usage.json")) return bufferedAnswer(`${USAGE}\n0\n`);
      throw new Error(`unexpected command: ${line.slice(0, 60)}`);
    });

    void sandbox.runMarked(
      MARKER,
      shellCommand("bun run runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "attempt-1", redact: [], launchNonce: "nonce-force-1" },
    );
    const started = Date.now();
    const outcome = await sandbox.preempt!(MARKER, "attempt-1", { graceMs: 40 });

    expect(outcome).toEqual({
      kind: "preempted",
      mode: "forced-kill",
      exitCode: null,
      launchNonce: "nonce-force-1",
      tokenUsage: USAGE,
    });
    expect(kills).toEqual([15, 9]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(destroyCalls).toContain("container");
    expect(container.signal.mock.calls.length).toBe(0);
    expect(container.monitor.mock.calls.length).toBe(0);
  });

  test("preempt after a DO rebuild (no live handle) sends TERM to the pid's pgid, polls observeProcess and destroys (mode pgid-kill)", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const USAGE = '{"total":11}';
    const ATTEMPT = "att-rebuild-1";
    let probes = 0;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === preemptSignalCommand(ATTEMPT, "TERM")) {
        return bufferedAnswer("pid=4242 pgid=4242\nsignalled\n");
      }
      if (line.includes("review-token-usage.json")) return bufferedAnswer(`${USAGE}\n0\n`);
      probes += 1;
      return bufferedAnswer(
        "boot=boot-a\npid=4242\nstarted=1700000000000\nnonce=nonce-rebuilt\nexit=143\n",
      );
    });

    const outcome = await sandbox.preempt!(MARKER, ATTEMPT, { graceMs: 400 });

    expect(outcome).toEqual({
      kind: "preempted",
      mode: "pgid-kill",
      exitCode: 143,
      launchNonce: "nonce-rebuilt",
      tokenUsage: USAGE,
    });
    expect(execCalls.some((call) => call.cmd.at(-1) === preemptSignalCommand(ATTEMPT, "TERM"))).toBe(true);
    expect(probes).toBe(1);
    expect(destroyCalls).toContain("container");
    expect(container.signal.mock.calls.length).toBe(0);
    expect(container.monitor.mock.calls.length).toBe(0);
  });

  test("preempt with a pid that survives the grace runs the KILL builder before destroying (mode forced-kill)", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const USAGE = '{"total":3}';
    const ATTEMPT = "att-rebuild-2";
    const events: string[] = [];
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === preemptSignalCommand(ATTEMPT, "TERM")) {
        return bufferedAnswer("pid=4242 pgid=4242\nsignalled\n");
      }
      if (line === preemptSignalCommand(ATTEMPT, "KILL")) {
        events.push("kill");
        return bufferedAnswer("pid=4242 pgid=4242\nsignalled\n");
      }
      if (line.includes("review-token-usage.json")) return bufferedAnswer(`${USAGE}\n0\n`);
      return bufferedAnswer(
        "boot=boot-a\npid=4242\nstarted=1700000000000\nnonce=nonce-rebuild-2\nstate=running\n",
      );
    });
    const originalDestroy = container.destroy;
    container.destroy = mock(async () => {
      events.push("destroy");
      await originalDestroy();
    });

    const outcome = await sandbox.preempt!(MARKER, ATTEMPT, { graceMs: 25 });

    expect(outcome).toEqual({
      kind: "preempted",
      mode: "forced-kill",
      exitCode: null,
      launchNonce: "nonce-rebuild-2",
      tokenUsage: USAGE,
    });
    expect(execCalls.some((call) => call.cmd.at(-1) === preemptSignalCommand(ATTEMPT, "KILL"))).toBe(true);
    expect(events).toEqual(["kill", "destroy"]);
    expect(destroyCalls).toContain("container");
    expect(container.signal.mock.calls.length).toBe(0);
    expect(container.monitor.mock.calls.length).toBe(0);
  });

  test("preempt on a foreign marker kills nothing and answers marker-mismatch", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;

    const outcome = await sandbox.preempt!("mstar.review-attempt/v1:other\n", "att-foreign", {
      graceMs: 100,
    });

    expect(outcome).toEqual({ kind: "marker-mismatch" });
    expect(destroyCalls).toEqual([]);
    expect(
      execCalls.every((call) => (call.cmd.at(-1) ?? "").includes("/tmp/mstar-review-attempt")),
    ).toBe(true);
    expect(container.signal.mock.calls.length).toBe(0);
  });

  test("preempt on a retired slot answers retired", async () => {
    reset();
    const { sandbox } = makeDo(true);
    markerBytes = MARKER;
    expect(await sandbox.destroyMarked(MARKER, { kind: "retained" })).toBe("destroyed");
    const before = execCalls.length;

    expect(await sandbox.preempt!(MARKER, "att-retired", { graceMs: 100 })).toEqual({ kind: "retired" });
    expect(execCalls.length).toBe(before);
  });

  test("preempt on a stopped slot answers not-running", async () => {
    reset();
    const { sandbox } = makeDo(false);

    expect(await sandbox.preempt!(MARKER, "att-stopped", { graceMs: 100 })).toEqual({
      kind: "not-running",
    });
    expect(execCalls).toEqual([]);
    expect(destroyCalls).toEqual([]);
  });
});

describe("getSandbox", () => {
  test("lowercases the id (DO names are case-sensitive; 0.12 normalizeId is gone) and returns the stub contract", async () => {
    reset();
    const names: string[] = [];
    const stub: ReviewSandbox = {
      provision: async () => ({ kind: "provisioned" }),
      runCommand: async () => ({ stdout: "out", stderr: "", exitCode: 0 }),
      runMarked: async () => ({ kind: "ran", stdout: "out", stderr: "", exitCode: 0 }),
      writeFile: async () => ({ kind: "written" }),
      destroyMarked: async () => "destroyed",
      observeProcess: NO_OBSERVATION,
      destroy: async () => {},
    };
    const binding = { getByName(name: string): ReviewSandbox { names.push(name); return stub; } };

    const sandbox = await getSandbox(binding, "Smoke-ABC-123");

    expect(names).toEqual(["smoke-abc-123"]);
    expect(await sandbox.runCommand(shellCommand("echo hi"))).toEqual({ stdout: "out", stderr: "", exitCode: 0 });
    await sandbox.destroy();
    expect(destroyCalls).toEqual([]);
  });
});

describe("SandboxV1 stdin transport (the credential channel)", () => {
  const PAYLOAD = '{"version":1,"pools":{"ark":["secret-key"]}}';

  test("a stdin payload is written through the exec pipe and the stream is CLOSED (a reader waiting for EOF completes)", async () => {
    reset();
    execStdin = "reader";
    execResult = { stdout: bytes("envelope\n"), stderr: new ArrayBuffer(0), exitCode: 0 };
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("bun run runner.ts"), {
      cwd: "/workspace/repo",
      env: { OMP_REVIEW_MODEL: "ark/deepseek-v4-flash" },
      stdin: PAYLOAD,
    });

    expect(execCalls).toEqual([
      {
        cmd: ["timeout", "--kill-after=5", "600", "/bin/sh", "-lc", "bun run runner.ts"],
        opts: { cwd: "/workspace/repo", env: { OMP_REVIEW_MODEL: "ark/deepseek-v4-flash" }, stdin: "pipe" },
      },
    ]);
    expect(execStdinBytes).toBe(PAYLOAD);
    expect(execStdinEof).toBe(true);
    expect(result).toEqual({ stdout: "envelope\n", stderr: "", exitCode: 0 });
  });

  test("no stdin option → the exec starts with no stdin pipe (the platform sends EOF)", async () => {
    reset();
    const { sandbox } = makeDo();

    await sandbox.runCommand(shellCommand("git status"), { timeout: 120_000 });

    expect(Object.hasOwn(execCalls[0]!.opts as object, "stdin")).toBe(false);
  });

  test("an oversized payload fails closed BEFORE the container starts — and the error carries the size, never the payload", async () => {
    reset();
    const { sandbox } = makeDo();
    const payload = `s${"e".repeat(MAX_EXEC_STDIN_BYTES)}`;

    let message = "";
    try {
      await sandbox.runCommand(shellCommand("bun run runner.ts"), { stdin: payload });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      `the exec stdin payload is ${MAX_EXEC_STDIN_BYTES + 1} bytes, above the ${MAX_EXEC_STDIN_BYTES}-byte bound`,
    );
    expect(message).not.toContain("seee");
    expect(startCalls).toEqual([]);
    expect(execCalls).toEqual([]);
  });

  test("the documented worst-case runner input (4 × ceil(512 KiB / 3) = 699,052 bytes) fits the cap and reaches the child", async () => {
    reset();
    execStdin = "reader";
    const { sandbox } = makeDo();
    const payload = "x".repeat(4 * Math.ceil((512 * 1024) / 3));

    await sandbox.runCommand(shellCommand("bun run runner.ts"), { stdin: payload });

    expect(payload.length).toBe(699_052);
    expect(execCalls).toHaveLength(1);
    expect(execStdinBytes).toBe(payload);
    expect(execStdinEof).toBe(true);
  });

  test("a stdin write failure on a child that claims success is refused (never a keyless run reported as ok)", async () => {
    reset();
    execStdin = "error-on-write";
    execResult = { stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0), exitCode: 0 };
    const { sandbox } = makeDo();

    let message = "";
    try {
      await sandbox.runCommand(shellCommand("bun run runner.ts"), { stdin: PAYLOAD });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe("exec stdin closed before the payload was delivered");
    expect(message).not.toContain("secret-key");
  });

  test("a stdin write failure keeps the child's own non-zero exit code AND its own evidence", async () => {
    reset();
    execStdin = "error-on-write";
    execResult = { stdout: new ArrayBuffer(0), stderr: bytes("review: cannot read runner input\n"), exitCode: 1 };
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("bun run runner.ts"), { stdin: PAYLOAD });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      "review: cannot read runner input\nexec stdin: exec stdin closed before the payload was delivered",
    );
  });

  test("output collection starts BEFORE the payload write (a child whose full output pipe blocks the stdin write cannot deadlock the run)", async () => {
    reset();
    execStdin = "gated-write";
    execResult = { stdout: bytes("envelope\n"), stderr: new ArrayBuffer(0), exitCode: 0 };
    const { sandbox } = makeDo();

    const result = await sandbox.runCommand(shellCommand("bun run runner.ts"), { stdin: PAYLOAD });

    expect(stdinWriteSawDrain).toBe(true);
    expect(stdinEvents).toEqual(["write", "write-settled", "close"]);
    expect(execStdinEof).toBe(true);
    expect(result).toEqual({ stdout: "envelope\n", stderr: "", exitCode: 0 });
  });

  test("runCommand does not settle until the delayed write does, and the sink closes only after it (awaited backpressure)", async () => {
    reset();
    execStdin = "delayed-write";
    const { sandbox } = makeDo();

    let settled = false;
    const run = sandbox
      .runCommand(shellCommand("bun run runner.ts"), { stdin: PAYLOAD })
      .then((value) => {
        settled = true;
        return value;
      });

    await Bun.sleep(10);
    expect(settled).toBe(false);
    expect(stdinEvents).toEqual(["write"]);
    expect(execStdinEof).toBe(false);

    openWriteGate();
    await run;

    expect(settled).toBe(true);
    expect(stdinEvents).toEqual(["write", "write-settled", "close"]);
    expect(execStdinBytes).toBe(PAYLOAD);
    expect(execStdinEof).toBe(true);
  });
});

describe("SandboxV1 runner-input file transport (Files.writeFile)", () => {
  const MARKER = "mstar:attempt:file";
  const PATH = "/workspace/review-input.json";
  const DEADLINE = () => Date.now() + 60_000;

  function writtenBytes(): Uint8Array {
    return concatChunks(shimWriteChunks);
  }

  test("a multi-megabyte document is streamed intact with NO base64 expansion", async () => {
    reset();
    markerBytes = MARKER;
    const { sandbox } = makeDo(true);
    const content = encoder.encode(JSON.stringify({ payload: "a".repeat(3 * 1024 * 1024) }));
    expect(content.byteLength).toBeGreaterThan(2 * 1024 * 1024);

    expect(await sandbox.writeFile(MARKER, PATH, content, { deadlineEpochMs: DEADLINE() })).toEqual({
      kind: "written",
    });

    const written = writtenBytes();
    expect(written.byteLength).toBe(content.byteLength);
    expect(Buffer.from(written).equals(Buffer.from(content))).toBe(true);
    // The document never rides an exec argument or the stdin pipe.
    expect(execCalls.some((call) => call.cmd.some((arg) => arg.includes("base64")))).toBe(false);
  });

  test("a document past the platform file cap fails closed BEFORE the container is touched", async () => {
    reset();
    const { sandbox } = makeDo(true);
    const content = new Uint8Array(MAX_RUNNER_INPUT_FILE_BYTES + 1);

    let message = "";
    try {
      await sandbox.writeFile(MARKER, PATH, content, { deadlineEpochMs: DEADLINE() });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      `the runner input file is ${MAX_RUNNER_INPUT_FILE_BYTES + 1} bytes, above the ${MAX_RUNNER_INPUT_FILE_BYTES}-byte bound`,
    );
    expect(execCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("a stopped or foreign slot is never written to", async () => {
    reset();
    const stopped = makeDo(false).sandbox;
    expect(await stopped.writeFile(MARKER, PATH, encoder.encode("{}"), { deadlineEpochMs: DEADLINE() })).toEqual({
      kind: "not-running",
    });

    reset();
    markerBytes = "mstar:attempt:someone-else";
    const foreign = makeDo(true).sandbox;
    expect(await foreign.writeFile(MARKER, PATH, encoder.encode("{}"), { deadlineEpochMs: DEADLINE() })).toEqual({
      kind: "marker-mismatch",
    });
    expect(execCalls.some((call) => isShimWrite(call.cmd))).toBe(false);
  });

  test("a file-write fault retains no document text in its cause", async () => {
    reset();
    markerBytes = MARKER;
    // A fragment of ordinary review text — not a recognizable secret shape.
    const fragment = "review-snippet-alpha-not-a-secret";
    shimWriteError = new Error(`shim refused payload ${fragment}`);
    const { sandbox } = makeDo(true);

    const outcome = await sandbox.writeFile(
      MARKER,
      PATH,
      encoder.encode(JSON.stringify({ snippet: fragment })),
      { deadlineEpochMs: DEADLINE() },
    );
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.cause).not.toContain(fragment);
    expect(outcome.cause).toContain("the sandbox file write failed");
  });

  test("a structurally valid SandboxFileError cannot carry review text or its code into the cause", async () => {
    reset();
    markerBytes = MARKER;
    const fragment = "review-snippet-alpha-not-a-secret";
    // The SDK's `SandboxFileError.is` is STRUCTURAL: any Error named
    // SandboxFileError with an `E[A-Z0-9]+` code passes it. A constant UUID
    // suffix or a real typed error must not become a text channel.
    const shaped = Object.assign(new Error(`shim refused payload ${fragment}`), {
      name: "SandboxFileError",
      code: "EPRIVATEREVIEWTEXT",
      operation: "writeFile",
      path: PATH,
      detail: `detail ${fragment}`,
    });
    shimWriteError = shaped;
    const { sandbox } = makeDo(true);

    const outcome = await sandbox.writeFile(
      MARKER,
      PATH,
      encoder.encode(JSON.stringify({ snippet: fragment })),
      { deadlineEpochMs: DEADLINE() },
    );
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.cause).not.toContain(fragment);
    expect(outcome.cause).not.toContain("EPRIVATEREVIEWTEXT");
    expect(outcome.cause).toContain("the sandbox file write failed");
  });

  test("a write the deadline abandons cannot touch the file a later execution uses", async () => {
    reset();
    markerBytes = MARKER;
    const { sandbox } = makeDo(true);
    const first = encoder.encode(JSON.stringify({ snippet: "first-document-fragment" }));
    const second = encoder.encode(JSON.stringify({ snippet: "second-document-fragment" }));
    const gate = Promise.withResolvers<void>();
    shimWriteGate = gate.promise;

    // The stalled write spends its deadline and the fence returns.
    expect((await sandbox.writeFile(MARKER, `${PATH}.first`, first, { deadlineEpochMs: Date.now() + 20 })).kind).toBe(
      "deadline-spent",
    );

    // The retry uses a fresh path and completes while the old shim may still run.
    shimWriteGate = undefined;
    expect(
      await sandbox.writeFile(MARKER, `${PATH}.second`, second, { deadlineEpochMs: DEADLINE() }),
    ).toEqual({ kind: "written" });
    expect(shimFiles.get(`${PATH}.second`)).toEqual(second);

    // The abandoned write delivers LATE — only to its own abandoned path.
    gate.resolve();
    await Bun.sleep(5);
    expect(shimFiles.get(`${PATH}.first`)).toEqual(first);
    expect(shimFiles.get(`${PATH}.second`)).toEqual(second);
  });

  test("a spent deadline refuses the write without opening a shim process", async () => {
    reset();
    markerBytes = MARKER;
    const { sandbox } = makeDo(true);

    const outcome = await sandbox.writeFile(MARKER, PATH, encoder.encode("{}"), {
      deadlineEpochMs: Date.now() - 1,
    });
    expect(outcome.kind).toBe("deadline-spent");
    expect(execCalls.some((call) => isShimWrite(call.cmd))).toBe(false);
  });
});

describe("SandboxV1 exec argv/env bounds", () => {
  test("a command or env value past the per-argument bound fails closed BEFORE any process starts — and the error carries no text", async () => {
    reset();
    const { sandbox } = makeDo();
    const command = "z".repeat(MAX_EXEC_COMMAND_BYTES + 1);

    let message = "";
    try {
      await sandbox.runCommand(shellCommand(command));
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      `exec command is ${MAX_EXEC_COMMAND_BYTES + 1} bytes, above the ${MAX_EXEC_COMMAND_BYTES}-byte bound`,
    );
    expect(message).not.toContain("zzz");
    expect(execCalls).toEqual([]);
    expect(startCalls).toEqual([]);

    reset();
    try {
      await sandbox.runCommand(shellCommand("echo hi"), { env: { BIG: "e".repeat(MAX_EXEC_ENV_VALUE_BYTES + 1) } });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      `exec env BIG is ${MAX_EXEC_ENV_VALUE_BYTES + 1} bytes, above the ${MAX_EXEC_ENV_VALUE_BYTES}-byte bound`,
    );
    expect(message).not.toContain("eee");
    expect(execCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("the bound counts UTF-8 bytes, not string length (a multibyte command past the cap is refused)", async () => {
    reset();
    const { sandbox } = makeDo();
    const command = "字".repeat(MAX_EXEC_COMMAND_BYTES / 3 + 1);
    const bytes = new TextEncoder().encode(command).byteLength;

    let message = "";
    try {
      await sandbox.runCommand(shellCommand(command));
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain(String(bytes));
    expect(execCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("a command and an env value exactly AT the bound are accepted (the cap is a strict >)", async () => {
    reset();
    const { sandbox } = makeDo();

    await sandbox.runCommand(shellCommand("c".repeat(MAX_EXEC_COMMAND_BYTES)));
    expect(execCalls).toHaveLength(1);

    reset();
    await sandbox.runCommand(shellCommand("echo hi"), { env: { BIG: "e".repeat(MAX_EXEC_ENV_VALUE_BYTES) } });
    expect(execCalls).toHaveLength(1);
  });
});

describe("SandboxV1 absolute exec deadline", () => {
  function proofSpendingContainer(proofSpentMs: number, clock: { now: number }) {
    const { sandbox, container } = makeDo(true);
    container.exec = mock(async (cmd: string[], opts?: unknown) => {
      if (cmd[cmd.length - 1]?.includes("cat --")) {
        clock.now += proofSpentMs;
        execCalls.push({ cmd, opts });
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      execCalls.push({ cmd, opts });
      return {
        stdin: null,
        output: async () => ({ stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0), exitCode: 0 }),
      };
    });
    return { sandbox, container };
  }

  test("a proof that consumed the window starts nothing", async () => {
    reset();
    await withFrozenClock(async (clock) => {
      const { sandbox } = proofSpendingContainer(10_000, clock);
      const result = await sandbox.runMarked(MARKER, shellCommand("bun run x"), {
        deadlineEpochMs: clock.now + 10_000,
      });
      expect(result).toEqual({ kind: "deadline-spent", remainingMs: 0 });
    });
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.cmd[execCalls[0]!.cmd.length - 1]).toContain("cat --");
  });

  test("the argv carries the container-side computation, not a frozen duration", async () => {
    reset();
    let deadline = 0;
    await withFrozenClock(async (clock) => {
      const { sandbox } = proofSpendingContainer(4_000, clock);
      deadline = clock.now + 10_000;
      const result = await sandbox.runMarked(MARKER, shellCommand("bun run x"), {
        deadlineEpochMs: deadline,
      });
      expect(result.kind).toBe("ran");
    });
    const child = execCalls.find((call) => call.cmd[call.cmd.length - 1] === "bun run x")!;
    expect(child.cmd.slice(0, 3)).toEqual(["/bin/sh", "-c", EXEC_DEADLINE_WRAPPER]);
    expect(child.cmd[2]).toContain("$(date +%s)");
    expect(child.cmd[2]).toContain("exec timeout --kill-after=$grace_s");
    expect(child.cmd[4]).toBe(String(Math.floor(deadline / 1000)));
    expect(child.cmd[6]).toBe("bun run x");
    expect(child.cmd).not.toContain("timeout");
  });

  test("a container clock past the deadline REFUSES with 125 and does not run the runner", () => {
    // 125 is the wrapper's own refusal (nothing started). 124 stays the
    // platform timeout kill, which is a different fact about a running command.
    const past = Math.floor(Date.now() / 1000) - 60;
    const result = Bun.spawnSync(["/bin/sh", "-c", EXEC_DEADLINE_WRAPPER, "mstar-deadline", String(past), "5000", "echo ran"]);
    expect(result.exitCode).toBe(125);
    expect(result.stdout.toString()).toBe("");
  });

  test("the probe-only clock runs in the final second and refuses a window it can prove spent", () => {
    // The container clock decides what it can prove: GNU `date` answers epoch
    // milliseconds, a whole-second clock cannot express a sub-second window.
    const clock = Bun.spawnSync(["/bin/sh", "-c", "date +%s%3N 2>/dev/null"]).stdout.toString().trim();
    const millisecondClock = /^\d{13}$/.test(clock);

    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    function runProbe(deadlineMs: number) {
      const dateStub = millisecondClock
        ? `date() { echo ${nowMs}; }`
        : `date() { if [ "$1" = "+%s" ]; then echo ${nowSeconds}; else echo ${nowMs}0; fi; }`;
      return Bun.spawnSync([
        "/bin/sh",
        "-c",
        `${dateStub}; ${EXEC_PROBE_DEADLINE_WRAPPER}`,
        "mstar-probe",
        String(deadlineMs),
        "printf ok",
      ]);
    }

    // 800 ms left: inside the paid process's kill reserve and inside the final
    // second. The host admitted it, so the probe starts and answers.
    const ran = runProbe(nowMs + 800);
    expect(ran.stderr.toString()).toBe("");
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.toString()).toBe("ok");

    // A window the clock can PROVE spent always refuses in the wrapper itself,
    // with the sentinel the paid wrapper also uses.
    const refused = runProbe(nowMs - (millisecondClock ? 1 : 2_000));
    expect(refused.exitCode).toBe(125);
    expect(refused.stderr.toString()).toContain(EXEC_DEADLINE_REFUSED_SENTINEL);
    expect(refused.stdout.toString()).toBe("");
  });
});

describe("SandboxV1 paid exec observer", () => {
  const STREAM_STDOUT = '{"schema":"mstar.review/v1","summary":"审查通过"}';

  type StreamedProcess = {
    stdin: null;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exitCode: Promise<number>;
    output: () => Promise<never>;
  };

  function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }

  function streamedProcess(stdout: Uint8Array[], stderr: ReadableStream<Uint8Array>, exitCode: Promise<number>): StreamedProcess {
    return {
      stdin: null,
      stdout: streamOf(stdout),
      stderr,
      exitCode,
      output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
    };
  }

  function installPaidExec(container: FakeContainer, paid: () => StreamedProcess): void {
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return paid();
    });
  }

  function parseForwarded(lines: string[]): Record<string, unknown>[] {
    return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  test("the paid exec forwards redacted stderr before the reply settles", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = "unshaped-credential-9f3a2b";
    const { promise: exitCode, resolve: settle } = Promise.withResolvers<number>();
    const { promise: forwardedProgress, resolve: markForwarded } = Promise.withResolvers<void>();
    installPaidExec(container, () =>
      streamedProcess(
        [encoder.encode('{"schema":"mstar.review/v1"}')],
        streamOf([
          encoder.encode(
            `token ${secret}\n{"event":"review_stage","stage":"seats"}\npartial setup line\n`,
          ),
        ]),
        exitCode,
      ),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
      if (JSON.stringify(line).includes("review_stage")) markForwarded();
    });
    try {
      const pending = sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-1", redact: [secret] },
      );
      await forwardedProgress;
      // The evidence arrived WHILE the child was still running: `exitCode` has
      // not settled, so nothing here can have come from the reply.
      const forwarded = parseForwarded(lines);
      expect(forwarded.some((event) => event.event === "runner_progress" && event.attempt_id === "att-1")).toBe(true);
      expect(forwarded.some((event) => event.event === "runner_stderr" && event.line === "token [REDACTED]")).toBe(true);
      expect(lines.join("\n")).not.toContain(secret);
      settle(0);
      const read = await pending;
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      expect(read.stdout).toBe('{"schema":"mstar.review/v1"}');
      expect(read.stderr).toContain("[REDACTED]");
    } finally {
      log.mockRestore();
    }
  });

  test("streamed stdout stays byte-correct while stderr forwarding is bounded", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const envelopeBytes = encoder.encode(STREAM_STDOUT);
    const cut = Math.floor(envelopeBytes.length / 2);
    const stderrLines = Array.from({ length: 250 }, (_, index) => `line-${index}-${"x".repeat(600)}`);
    installPaidExec(container, () =>
      streamedProcess(
        [envelopeBytes.slice(0, cut), envelopeBytes.slice(cut)],
        streamOf([encoder.encode(`${stderrLines.join("\n")}\ntail-line\n`)]),
        Promise.resolve(0),
      ),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-2", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      expect(read.stdout).toBe(STREAM_STDOUT);
      const forwarded = parseForwarded(lines);
      const stderrEvents = forwarded.filter((event) => event.event === "runner_stderr");
      expect(stderrEvents).toHaveLength(200);
      expect(forwarded.filter((event) => event.event === "runner_stderr_capped")).toHaveLength(1);
      for (const event of stderrEvents) {
        expect(typeof event.line).toBe("string");
        expect((event.line as string).length).toBeLessThanOrEqual(512);
      }
      expect(read.stderr.length).toBeLessThanOrEqual(64 * 1024);
      expect(read.stderr.endsWith("tail-line\n")).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test("a failed reply stream keeps prior forwarded lines and stays reply-lost", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled) {
          controller.error(new Error("reply socket closed"));
          return;
        }
        pulled = true;
        controller.enqueue(encoder.encode("phase one ok\n"));
      },
    });
    let pulled = false;
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-3", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(/^Error: reply socket closed \(after \d+ms\)$/);
      const forwarded = parseForwarded(lines);
      expect(forwarded.some((event) => event.event === "runner_stderr" && event.line === "phase one ok")).toBe(true);
      expect(forwarded.filter((event) => event.event === "runner_exec_lost")).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });

  test("a paid exec whose stream misses the host timer keeps prior lines and reports the drain timeout", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const never = Promise.withResolvers<number>().promise;
    installPaidExec(container, () => streamedProcess([], streamOf([encoder.encode("phase one ok\n")]), never));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const started = Date.now();
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        // The pre-exec guard needs KILL_GRACE_MS left at entry and after the
        // marker read; the drain then waits the same grace past the deadline.
        { deadlineEpochMs: started + 7_000 },
        { attemptId: "att-4", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(
        /^Error: the host timer expired while the exec output was being drained \(after \d+ms\)$/,
      );
      const forwarded = parseForwarded(lines);
      expect(forwarded.some((event) => event.event === "runner_stderr" && event.line === "phase one ok")).toBe(true);
      expect(forwarded.filter((event) => event.event === "runner_exec_lost")).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  }, 20_000);

  test("a structured stderr line is exact-redacted after JSON decoding", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = 'pa"ss\\word-credential-9f3a2b';
    const structured = JSON.stringify({ event: "review_seat_note", message: `token ${secret}`, path: "a\\b" });
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${structured}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-5", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines).filter((event) => event.event === "runner_stderr");
      expect(forwarded).toHaveLength(1);
      const inner = JSON.parse(String(forwarded[0]!.line)) as { message?: string; path?: string };
      expect(inner.message).toBe("token [REDACTED]");
      expect(inner.path).toBe("a\\b");
      expect(lines.join("\n")).not.toContain("credential-9f3a2b");
      expect(read.stderr).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("a lost reply keeps recent stderr past the forward cap and the unterminated fragment", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const stderrLines = Array.from({ length: 250 }, (_, index) => `line-${index}-${"x".repeat(80)}`);
    const chunk = encoder.encode(`${stderrLines.join("\n")}\npending-fragment`);
    let pulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled) {
          controller.error(new Error("reply socket closed"));
          return;
        }
        pulled = true;
        controller.enqueue(chunk);
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-6", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(200);
      const lost = forwarded.find((event) => event.event === "runner_exec_lost");
      expect(lost).toBeDefined();
      const recent = String(lost!.recent_stderr);
      expect(recent).toContain("pending-fragment");
      expect(recent).toContain("line-249-");
      expect(recent.length).toBeLessThanOrEqual(4 * 1024);
    } finally {
      log.mockRestore();
    }
  });

  test("an oversized unterminated line is bounded and replaced by a marker", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const huge = "z".repeat(200_000);
    let step = 0;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) controller.enqueue(encoder.encode(huge));
        else if (step === 2) controller.enqueue(encoder.encode("\n"));
        else controller.close();
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-7", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      expect(encoder.encode(read.stderr).byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(read.stderr.length).toBeLessThan(huge.length);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
      expect(forwarded.filter((event) => event.event === "runner_stderr_oversized")).toHaveLength(1);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(10_000);
    } finally {
      log.mockRestore();
    }
  });

  test("an unterminated stderr tail is kept as the final line", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode("partial-tail")]), Promise.resolve(0)),
    );
    const read = await sandbox.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "att-8", redact: [] },
    );
    if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
    // The fragment never had a terminator, so none is invented for it.
    expect(read.stderr).toBe("partial-tail");
    expect(read.evidence?.stderr_tail).toBe("partial-tail");
  });

  test("a stalled credential write cannot hold the paid exec past its deadline", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    let writeAttempted = false;
    const stdin = new WritableStream<Uint8Array>({
      write() {
        writeAttempted = true;
        return new Promise<void>(() => {});
      },
    });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin,
        stdout: streamOf([]),
        stderr: streamOf([]),
        exitCode: Promise.withResolvers<number>().promise,
        output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
      };
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const started = Date.now();
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { stdin: "credential-payload", deadlineEpochMs: started + 6_000 },
        { attemptId: "att-9", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(/drained/);
      expect(writeAttempted).toBe(true);
      // The abandoned credential writer is released with the rest of the pipes.
      expect(stdin.locked).toBe(false);
      expect(parseForwarded(lines).filter((event) => event.event === "runner_exec_lost")).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  }, 25_000);

  test("a stalled reader cancellation is bounded and still returns reply-lost", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const stalled = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin: null,
        stdout: stalled(),
        stderr: stalled(),
        exitCode: Promise.withResolvers<number>().promise,
        output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
      };
    });
    const started = Date.now();
    const read = await sandbox.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { deadlineEpochMs: started + 6_000 },
      { attemptId: "att-10", redact: [] },
    );
    if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
    // Deadline grace (11s) plus the bounded cancellation (1s), never the gate.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 25_000);

  test("an incomplete structured line is replaced by a marker and never leaks", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = 'pa"ss\\word-credential-9f3a2b';
    const full = JSON.stringify({ event: "review_seat_note", message: `token ${secret}` });
    const partial = full.slice(0, full.length - 8);
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${partial}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-11", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
      const incomplete = forwarded.find((event) => event.event === "runner_stderr_incomplete");
      expect(incomplete?.bytes).toBe(encoder.encode(partial).byteLength);
      expect(lines.join("\n")).not.toContain("credential-9f3a2b");
      expect(lines.join("\n")).not.toContain("pa\\\"ss\\\\word");
      expect(read.stderr).not.toContain("credential-9f3a2b");
    } finally {
      log.mockRestore();
    }
  });

  test("an interrupted structured pending fragment never reaches lost-reply evidence", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = 'pa"ss\\word-credential-9f3a2b';
    const full = JSON.stringify({ event: "review_seat_note", message: `token ${secret}` });
    const chunk = encoder.encode(`phase one ok\n${full.slice(0, full.length - 8)}`);
    let pulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled) {
          controller.error(new Error("reply socket closed"));
          return;
        }
        pulled = true;
        controller.enqueue(chunk);
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-12", redact: [secret] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr_incomplete")).toHaveLength(1);
      const lost = forwarded.find((event) => event.event === "runner_exec_lost");
      const recent = String(lost!.recent_stderr);
      expect(recent).toBe("phase one ok\n");
      expect(recent).not.toContain("credential-9f3a2b");
      expect(lines.join("\n")).not.toContain("credential-9f3a2b");
    } finally {
      log.mockRestore();
    }
  });

  test("an oversized line with a credential across the trimmed head leaks nothing", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const credential = `uniq-${"C".repeat(80_000)}-credential-end`;
    const huge = `${"A".repeat(10_000)}${credential}`;
    let step = 0;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) controller.enqueue(encoder.encode(huge));
        else if (step === 2) controller.enqueue(encoder.encode("\n"));
        else controller.close();
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-13", redact: [credential] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      // The trimmed head crossed the credential, so nothing from the line may
      // survive in the reply or the log.
      expect(read.stderr).not.toContain("credential-end");
      expect(read.stderr).not.toContain("uniq-");
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr_oversized")).toHaveLength(1);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
      expect(lines.join("\n")).not.toContain("credential-end");
    } finally {
      log.mockRestore();
    }
  });

  test("an oversized pending line that errors keeps no suffix in lost-reply evidence", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const credential = `uniq-${"D".repeat(80_000)}-oversized-pending-end`;
    const chunk = encoder.encode(`${"A".repeat(5_000)}${credential}`);
    let pulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled) {
          controller.error(new Error("reply socket closed"));
          return;
        }
        pulled = true;
        controller.enqueue(chunk);
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-14", redact: [credential] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr_oversized")).toHaveLength(1);
      const lost = forwarded.find((event) => event.event === "runner_exec_lost");
      expect(String(lost!.recent_stderr)).toBe("[runner_stderr_oversized]");
      expect(lines.join("\n")).not.toContain("oversized-pending-end");
    } finally {
      log.mockRestore();
    }
  });

  test("prefixed and incomplete JSON diagnostics never expose raw or escaped credentials", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = 'pa"ss\\word-credential-9f3a2b';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const complete = JSON.stringify({ event: "review_seat_note", message: `token ${secret}` });
    const prefixed = `console.log: ${escaped} done`;
    // The document is incomplete (its closing brace is gone) but the credential
    // itself is whole: both the prefixed and the bare forms carry the escaped
    // value in full.
    const truncatedDocument = complete.slice(0, complete.length - 1);
    const prefixedIncomplete = `note ${truncatedDocument}`;
    const incomplete = truncatedDocument;
    installPaidExec(container, () =>
      streamedProcess(
        [],
        streamOf([encoder.encode(`${prefixed}\n${prefixedIncomplete}\n${incomplete}\n`)]),
        Promise.resolve(0),
      ),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-15", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      // Every line carries JSON escapes but is not complete JSON, so all of it
      // is dropped wholesale; only the safe markers remain.
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
      expect(forwarded.filter((event) => event.event === "runner_stderr_incomplete")).toHaveLength(3);
      expect(lines.join("\n")).not.toContain("credential-9f3a2b");
      expect(read.stderr).not.toContain("credential-9f3a2b");
      expect(read.stderr).not.toContain('pa\\"ss');
    } finally {
      log.mockRestore();
    }
  });

  test("a writer-truncated prefixed escaped credential is discarded before logs and evidence", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = 'pa"ss\\word-credential-9f3a2b';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const truncated = escaped.slice(0, escaped.length - 6);
    const prefixed = `console.log: ${truncated}`;
    let pulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled) {
          controller.error(new Error("reply socket closed"));
          return;
        }
        pulled = true;
        controller.enqueue(encoder.encode(`${prefixed}\n${prefixed}`));
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-16", redact: [secret] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
      expect(forwarded.filter((event) => event.event === "runner_stderr_incomplete").length).toBeGreaterThanOrEqual(1);
      const lost = forwarded.find((event) => event.event === "runner_exec_lost");
      expect(String(lost!.recent_stderr)).toBe("");
      expect(lines.join("\n")).not.toContain("credential-");
      expect(lines.join("\n")).not.toContain('pa\\"ss');
    } finally {
      log.mockRestore();
    }
  });

  test("an escaped credential used as a JSON object key is redacted", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = 'pa"ss\\word-credential-9f3a2b';
    const structured = JSON.stringify({
      event: "review_seat_note",
      [secret]: "key-holder",
      [`${secret}-tail`]: 1,
      "[REDACTED]-tail": 2,
    });
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${structured}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-17", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines).filter((event) => event.event === "runner_stderr");
      expect(forwarded).toHaveLength(1);
      const inner = JSON.parse(String(forwarded[0]!.line)) as Record<string, unknown>;
      const keys = Object.keys(inner);
      expect(keys).toContain("[REDACTED]");
      expect(keys.some((key) => key.includes("credential-9f3a2b"))).toBe(false);
      expect(keys.filter((key) => key.startsWith("[REDACTED]-tail"))).toHaveLength(2);
      expect(new Set(keys).size).toBe(keys.length);
      expect(lines.join("\n")).not.toContain("credential-9f3a2b");
      expect(read.stderr).not.toContain("credential-9f3a2b");
    } finally {
      log.mockRestore();
    }
  });

  test("a digit-only credential serialized as a JSON number is redacted", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = "1234567890123456";
    const structured = JSON.stringify({ event: "review_seat_note", code: 1234567890123456 });
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${structured}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-18", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines).filter((event) => event.event === "runner_stderr");
      expect(forwarded).toHaveLength(1);
      const inner = JSON.parse(String(forwarded[0]!.line)) as { code: unknown };
      expect(inner.code).toBe("[REDACTED]");
      expect(lines.join("\n")).not.toContain(secret);
      expect(read.stderr).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("an over-deep diagnostic cannot turn a successful paid exec into reply-lost", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const nested = `${"[".repeat(100)}${"]".repeat(100)}`;
    const protoLine = '{"event":"review_seat_note","__proto__":{"polluted":true}}';
    installPaidExec(container, () =>
      streamedProcess(
        [encoder.encode('{"schema":"mstar.review/v1"}')],
        streamOf([encoder.encode(`${protoLine}\n${nested}\n`)]),
        Promise.resolve(0),
      ),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-19", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      expect(read.stdout).toBe('{"schema":"mstar.review/v1"}');
      expect(read.exitCode).toBe(0);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr_incomplete")).toHaveLength(1);
      const stderrEvents = forwarded.filter((event) => event.event === "runner_stderr");
      expect(stderrEvents).toHaveLength(1);
      const inner = JSON.parse(String(stderrEvents[0]!.line)) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(inner, "__proto__")).toBe(true);
      expect((inner as { polluted?: unknown }).polluted).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });

  test("an oversized line is dropped even when its newline shares the chunk", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const huge = `${"z".repeat(200_000)}\n`;
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(huge)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-20", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      expect(read.stderr).toBe("");
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
      expect(forwarded.filter((event) => event.event === "runner_stderr_oversized")).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });

  test("a stdin-failure note stays inside the 64 KiB tail with a multibyte line", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const stdin = new WritableStream<Uint8Array>({
      write() {
        throw new Error("EPIPE");
      },
    });
    const stderr = streamOf([
      encoder.encode(`${"é".repeat(30_000)}\n`),
      encoder.encode(`${"é".repeat(10_000)}\n`),
    ]);
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin,
        stdout: streamOf([]),
        stderr,
        exitCode: Promise.resolve(1),
        output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
      };
    });
    const read = await sandbox.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { stdin: "credential-payload", deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "att-21", redact: [] },
    );
    if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
    expect(read.exitCode).toBe(1);
    expect(encoder.encode(read.stderr).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(read.stderr.endsWith("exec stdin: exec stdin closed before the payload was delivered")).toBe(true);
  });

  test("incomplete notices and progress lines have bounded budgets", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const incompleteLines = Array.from({ length: 300 }, (_, index) => `prefix \\" ${index}`);
    const progressLines = Array.from({ length: 300 }, (_, index) =>
      JSON.stringify({ event: "review_progress", seat: "s", status: "running", requests: index, tool_count: 0 }),
    );
    installPaidExec(container, () =>
      streamedProcess(
        [],
        streamOf([encoder.encode(`${[...incompleteLines, ...progressLines].join("\n")}\n`)]),
        Promise.resolve(0),
      ),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-22", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.filter((event) => event.event === "runner_stderr_incomplete")).toHaveLength(200);
      expect(forwarded.filter((event) => event.event === "runner_stderr_capped")).toHaveLength(1);
      expect(forwarded.filter((event) => event.event === "runner_progress")).toHaveLength(100);
      expect(forwarded.filter((event) => event.event === "runner_progress_capped")).toHaveLength(1);
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test("a stalled paid dispatch emits a terminal event before any process exists", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return new Promise<never>(() => {});
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const started = Date.now();
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: started + 5_800 },
        { attemptId: "att-23", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(/dispatch answered/);
      const lost = parseForwarded(lines).find((event) => event.event === "runner_exec_lost");
      expect(lost).toBeDefined();
      expect(String(lost!.cause)).toMatch(/dispatch answered/);
      expect(String(lost!.recent_stderr)).toBe("");
    } finally {
      log.mockRestore();
    }
  }, 15_000);

  test("a rejected paid dispatch emits a terminal event and keeps reply-lost", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      throw new Error("dispatch socket closed");
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-24", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(/dispatch socket closed/);
      const lost = parseForwarded(lines).find((event) => event.event === "runner_exec_lost");
      expect(lost).toBeDefined();
      expect(String(lost!.cause)).toMatch(/dispatch socket closed/);
    } finally {
      log.mockRestore();
    }
  });

  test("an early exitCode rejection still drains queued stderr", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin: null,
        stdout: streamOf([]),
        stderr: streamOf([encoder.encode("phase one\n"), encoder.encode("fatal-line\n")]),
        exitCode: Promise.reject(new Error("exit socket closed")),
        output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
      };
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-25", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      expect(forwarded.some((event) => event.event === "runner_stderr" && event.line === "fatal-line")).toBe(true);
      const lost = forwarded.find((event) => event.event === "runner_exec_lost");
      expect(String(lost!.recent_stderr)).toContain("fatal-line");
      expect(String(lost!.cause)).toMatch(/exit socket closed/);
    } finally {
      log.mockRestore();
    }
  });

  test("the observe path keeps exit 124 as a normal result", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode("warn\n")]), Promise.resolve(124)),
    );
    const read = await sandbox.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "att-26", redact: [] },
    );
    if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
    expect(read.exitCode).toBe(124);
    expect(read.stderr).toBe("warn\n");
  });

  test("the observe path still recognizes the 125 deadline sentinel", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    installPaidExec(container, () =>
      streamedProcess(
        [],
        streamOf([encoder.encode("mstar-deadline-refused\n")]),
        Promise.resolve(125),
      ),
    );
    const read = await sandbox.runMarked(
      MARKER,
      shellCommand("bun runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "att-27", redact: [] },
    );
    expect(read).toMatchObject({ kind: "deadline-spent", remainingMs: 0 });
    if (read.kind !== "deadline-spent") throw new Error(`expected deadline-spent, got ${read.kind}`);
    // The evidence is additive: the classification is unchanged, the captured
    // stderr tail rides beside it.
    expect(read.evidence?.stderr_tail).toContain("mstar-deadline-refused");
  });

  test("a ran paid exec returns evidence with byte counts, a redacted stderr tail and milestones", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = "unshaped-credential-9f3a2b";
    const envelope = JSON.stringify({
      schema: "mstar.review/v1",
      verdict: "ship it",
      findings: [],
      tally: {
        verdict: "ship it",
        scorePct: 91,
        tally: { mustFix: 1, shouldFix: 0, nit: 2 },
        chatHeader: "x",
      },
    });
    const stdoutLine = `${envelope}\n`;
    const stderrText = `token ${secret}\n{"event":"review_stage","stage":"seats"}\n{"event":"runner_heartbeat"}\n`;
    installPaidExec(container, () =>
      streamedProcess(
        [encoder.encode(stdoutLine)],
        streamOf([encoder.encode(stderrText)]),
        Promise.resolve(0),
      ),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev1", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence).not.toBeNull();
      expect(evidence.stdout_bytes).toBe(encoder.encode(stdoutLine).byteLength);
      expect(evidence.stderr_bytes).toBe(encoder.encode(stderrText).byteLength);
      expect(evidence.stdout_kept_bytes).toBe(evidence.stdout_bytes);
      expect(evidence.stderr_kept_bytes).toBe(evidence.stderr_bytes);
      expect(evidence.stdout_tail).toContain('"mstar.review/v1"');
      expect(evidence.stderr_tail).toContain("[REDACTED]");
      expect(evidence.stderr_tail).not.toContain(secret);
      expect(evidence.milestones.map((milestone) => milestone.runner_event)).toEqual([
        "review_stage",
        "runner_heartbeat",
      ]);
      expect(evidence.notices).toEqual([]);
      expect(evidence.facts).toEqual([]);
      expect(evidence.result).toMatchObject({
        result_kind: "review_envelope",
        schema: "mstar.review/v1",
        verdict: "ship it",
        score_pct: 91,
        findings: { "must-fix": 0, "should-fix": 0, "may-fix": 0, nit: 0 },
        applied_model: null,
        exit_code: 0,
      });
      expect(evidence.result?.omitted).toContain("applied_model");
      // The capture is additive: one marker read and one paid exec, never a second exec.
      expect(execCalls).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });

  test("a reply lost in the drain keeps the evidence it had already collected", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const never = Promise.withResolvers<number>().promise;
    const stdoutChunk = encoder.encode('{"schema":"mstar.review/v1"}\n');
    const stderrChunk = encoder.encode("phase one ok\n");
    installPaidExec(container, () => streamedProcess([stdoutChunk], streamOf([stderrChunk]), never));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const started = Date.now();
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        // The drain waits KILL_GRACE_MS past the deadline; the marker read and
        // the pre-exec guard need the same margin.
        { deadlineEpochMs: started + 7_000 },
        { attemptId: "att-ev2", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(/the host timer expired while the exec output was being drained/);
      const evidence = read.evidence!;
      expect(evidence).not.toBeNull();
      expect(evidence.stdout_bytes).toBe(stdoutChunk.byteLength);
      expect(evidence.stderr_bytes).toBe(stderrChunk.byteLength);
      expect(evidence.stdout_kept_bytes).toBe(stdoutChunk.byteLength);
      expect(evidence.stderr_kept_bytes).toBe(stderrChunk.byteLength);
      expect(evidence.stdout_tail).toBe('{"schema":"mstar.review/v1"}\n');
      expect(evidence.stderr_tail).toBe("phase one ok\n");
      expect(evidence.result).toBeNull();
    } finally {
      log.mockRestore();
    }
  }, 20_000);

  test("a stdout line that cannot be proven clean is absent from the tail", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = "unshaped-credential-9f3a2b";
    // An unterminated structured line cannot be proven clean; the envelope is
    // never returned for it, so the tail must not carry it.
    const broken = `{"message":"token ${secret}"`;
    const stdoutText = `${broken}\nclean line\n`;
    installPaidExec(container, () =>
      streamedProcess([encoder.encode(stdoutText)], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev3", redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.stdout_bytes).toBe(encoder.encode(stdoutText).byteLength);
      expect(evidence.stdout_tail).toBe("clean line\n");
      expect(evidence.stdout_tail).not.toContain(secret);
      expect(evidence.result).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  test("an unterminated one-byte stdout keeps its exact bytes and no injected newline", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    installPaidExec(container, () =>
      streamedProcess([encoder.encode("x")], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev4", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.stdout_bytes).toBe(1);
      expect(evidence.stdout_kept_bytes).toBe(1);
      expect(evidence.stdout_tail).toBe("x");
    } finally {
      log.mockRestore();
    }
  });

  test("redaction expansion and shrink do not distort the kept-byte metadata", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const shortSecret = "abc";
    const longSecret = `prefix-${"z".repeat(80)}`;
    const stdoutText = `token ${shortSecret} and ${longSecret}\n`;
    installPaidExec(container, () =>
      streamedProcess([encoder.encode(stdoutText)], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev5", redact: [shortSecret, longSecret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      // `[REDACTED]` is longer than the short secret and shorter than the long
      // one; neither may change what the stream actually delivered.
      expect(evidence.stdout_tail).toBe("token [REDACTED] and [REDACTED]\n");
      expect(evidence.stdout_bytes).toBe(encoder.encode(stdoutText).byteLength);
      expect(evidence.stdout_kept_bytes).toBe(evidence.stdout_bytes);
    } finally {
      log.mockRestore();
    }
  });

  test("an oversized pending stderr fragment on a failed stream persists its notice", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const oversized = encoder.encode("x".repeat(70_000));
    let pulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(oversized);
          return;
        }
        controller.error(new Error("reply socket closed"));
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev6", redact: [] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.notices.some((notice) => notice.notice === "stderr_oversized")).toBe(true);
      expect(evidence.stderr_kept_bytes).toBe(0);
      expect(evidence.stderr_tail).toBe("[runner_stderr_oversized]");
    } finally {
      log.mockRestore();
    }
  });

  test("an incomplete pending stderr fragment on a failed stream persists its notice", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const secret = "unshaped-credential-9f3a2b";
    let pulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(encoder.encode(`{"message":"token ${secret}"`));
          return;
        }
        controller.error(new Error("reply socket closed"));
      },
    });
    installPaidExec(container, () => streamedProcess([], stderr, Promise.resolve(0)));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev7", redact: [secret] },
      );
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.notices.some((notice) => notice.notice === "stderr_incomplete")).toBe(true);
      expect(JSON.stringify(evidence)).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("the notice overflow marker counts the evicted and the rejected entry", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const lines = Array.from({ length: 33 }, (_, index) => `{"incomplete":${index}`).join("\n");
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${lines}\n`)]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev8", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const notices = read.evidence!.notices;
      expect(notices).toHaveLength(32);
      expect(notices[31]).toEqual({ notice: "truncated", detail: "2 dropped" });
    } finally {
      log.mockRestore();
    }
  });

  test("ordinary coverage is encoded shallowly and a long-seat summary stays within its bound", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const coverage = {
      seatsTotal: 31,
      seatsCompleted: 1,
      stoppedReason: "cap" as const,
      unreviewed: Array.from({ length: 30 }, (_, index) => ({
        seat: `seat-${index}-${"s".repeat(300)}`,
        scope: [`src/file-${index}.ts`],
        reason: "cap",
      })),
    };
    const envelope = JSON.stringify({
      schema: "mstar.review/v1",
      verdict: "ship it",
      findings: [],
      coverage,
    });
    installPaidExec(container, () =>
      streamedProcess([encoder.encode(`${envelope}\n`)], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev9", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const summary = read.evidence!.result!;
      expect(summary).not.toBeNull();
      expect(encoder.encode(JSON.stringify(summary)).byteLength).toBeLessThanOrEqual(4_096);
      expect(summary.omission_complete).toBe(false);
      const named = summary.omitted.filter((entry) => /^u:[0-9a-f]{12}$/.test(entry));
      expect(named.length).toBeLessThanOrEqual(16);
      expect(named.length).toBeGreaterThan(0);
      expect(summary.omitted.some((entry) => /^u:\+\d+:[0-9a-f]{12}$/.test(entry))).toBe(true);
      expect(summary.omitted).toContain("applied_model");
      // No raw (or truncated raw) seat name survives — identities are digests.
      for (const entry of summary.omitted) expect(entry.length).toBeLessThanOrEqual(40);
    } finally {
      log.mockRestore();
    }
  });

  test("a valid ordinary coverage keeps seat, reason and the shallow scope on the summary", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const envelope = JSON.stringify({
      schema: "mstar.review/v1",
      verdict: "ship it",
      findings: [],
      coverage: {
        seatsTotal: 3,
        seatsCompleted: 1,
        stoppedReason: "cap",
        unreviewed: [
          { seat: "seat-alpha", scope: ["src/a.ts", "src/b.ts"], reason: "cap" },
          { seat: "seat-beta", scope: ["src/c.ts"], reason: "cap" },
        ],
      },
    });
    installPaidExec(container, () =>
      streamedProcess([encoder.encode(`${envelope}\n`)], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-ev10", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const summary = read.evidence!.result!;
      expect(summary.coverage).toEqual({
        seatsTotal: 3,
        seatsCompleted: 1,
        stoppedReason: "cap",
        unreviewed: [
          { seat: "seat-alpha", scope: '["src/a.ts","src/b.ts"]', reason: "cap" },
          { seat: "seat-beta", scope: '["src/c.ts"]', reason: "cap" },
        ],
      });
      expect(summary.omitted).toEqual(["applied_model", "score_pct"]);
      expect(summary.omission_complete).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test("a combined stdout tail cuts by original bytes and never invents a newline", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const stdoutText = `${"z".repeat(16_000)}\n${"y".repeat(1_000)}`;
    installPaidExec(container, () =>
      streamedProcess([encoder.encode(stdoutText)], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-tail-stdout", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.stdout_bytes).toBe(17_001);
      expect(evidence.stdout_kept_bytes).toBe(16_384);
      expect(encoder.encode(evidence.stdout_tail!).byteLength).toBe(16_384);
      expect(evidence.stdout_tail!.endsWith("y".repeat(1_000))).toBe(true);
      expect(evidence.stdout_tail!.includes("\n")).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test("a combined stderr tail cuts by original bytes and keeps the final fragment unterminated", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const stderrText = `${"z".repeat(65_000)}\n${"y".repeat(1_000)}`;
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(stderrText)]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-tail-stderr", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.stderr_bytes).toBe(66_001);
      expect(evidence.stderr_kept_bytes).toBe(65_536);
      expect(evidence.stderr_tail!.endsWith("y".repeat(1_000))).toBe(true);
      expect(evidence.stderr_tail!.endsWith("\n")).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  test("an unterminated final stderr line keeps no newline", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode("warn")]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-stderr-tail", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      expect(evidence.stderr_tail).toBe("warn");
      expect(evidence.stderr_bytes).toBe(4);
      expect(evidence.stderr_kept_bytes).toBe(4);
    } finally {
      log.mockRestore();
    }
  });

  test("a scope secret with quotes and backslashes cannot survive JSON encoding", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const attemptId = "att-scope-redaction";
    const secret = 'tok"en\\escaped-9f3a2b';
    const envelope = JSON.stringify({
      schema: "mstar.review/v1",
      verdict: "ship it",
      findings: [],
      coverage: {
        seatsTotal: 2,
        seatsCompleted: 1,
        stoppedReason: "cap",
        unreviewed: [{ seat: "seat-a", scope: [`src/${secret}.ts`, "src/b.ts"], reason: "cap" }],
      },
    });
    installPaidExec(container, () =>
      streamedProcess([encoder.encode(`${envelope}\n`)], streamOf([]), Promise.resolve(0)),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId, redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const db = createMigratedTestD1();
      const observed = observeSandbox(
        {
          provision: async () => ({ kind: "provisioned" }),
          runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          runMarked: async () => read,
          writeFile: async () => ({ kind: "written" }),
          destroyMarked: async () => "destroyed",
          observeProcess: NO_OBSERVATION,
          destroy: async () => {},
        },
        {
          attemptId,
          progress: {
            failureStage: "sandbox",
            secretValues: [secret],
            runnerStartedAt: undefined,
            runnerReturned: true,
          },
        },
      );
      await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [secret] });
      for (const batch of drainSandboxDiagnostics(attemptId)) await appendAttemptEvents(db, batch);
      const events = await readAttemptEvents(db, attemptId);
      const summary = events.find((event) => event.event === "runner_result")!;
      const coverage = summary.data.coverage as { unreviewed: Array<{ scope: string }> };
      const storedScope = coverage.unreviewed[0]!.scope;
      expect(storedScope).not.toContain(secret);
      const decoded = JSON.parse(storedScope) as string[];
      expect(decoded.join("\n")).not.toContain(secret);
      expect(JSON.stringify(decoded)).toContain("[REDACTED]");
      expect(JSON.stringify(events)).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("redaction-expanded streams over their caps credit zero raw bytes and persist truncation", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const attemptId = "att-expansion";
    const secret = "abc";
    const stdoutText = `${secret.repeat(3_000)}\n`;
    const stderrText = `${secret.repeat(10_000)}\n`;
    installPaidExec(container, () =>
      streamedProcess(
        [encoder.encode(stdoutText)],
        streamOf([encoder.encode(stderrText)]),
        Promise.resolve(0),
      ),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId, redact: [secret] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const evidence = read.evidence!;
      // Redaction expanded each line past its cap; the retained suffix cannot be
      // mapped back to original bytes, so nothing is credited.
      expect(evidence.stdout_bytes).toBe(9_001);
      expect(evidence.stdout_kept_bytes).toBe(0);
      expect(evidence.stderr_bytes).toBe(30_001);
      expect(evidence.stderr_kept_bytes).toBe(0);

      const db = createMigratedTestD1();
      const observed = observeSandbox(
        {
          provision: async () => ({ kind: "provisioned" }),
          runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          runMarked: async () => read,
          writeFile: async () => ({ kind: "written" }),
          destroyMarked: async () => "destroyed",
          observeProcess: NO_OBSERVATION,
          destroy: async () => {},
        },
        {
          attemptId,
          progress: {
            failureStage: "sandbox",
            secretValues: [secret],
            runnerStartedAt: undefined,
            runnerReturned: true,
          },
        },
      );
      await observed.runMarked(MARKER, shellCommand("bun runner.ts"), {}, { attemptId, redact: [secret] });
      for (const batch of drainSandboxDiagnostics(attemptId)) await appendAttemptEvents(db, batch);
      const events = await readAttemptEvents(db, attemptId);
      const outputs = events.filter((event) => event.event === "sandbox_output");
      const stdout = outputs.find((event) => event.data.stream === "stdout")!;
      const stderr = outputs.find((event) => event.data.stream === "stderr")!;
      expect(stdout.data).toMatchObject({ bytes_total: 9_001, bytes_kept: 0, truncated: true });
      expect(stderr.data).toMatchObject({ bytes_total: 30_001, bytes_kept: 0, truncated: true });
    } finally {
      log.mockRestore();
    }
  });

  test("the overflow record is reserved so the summary always fits", async () => {
    const base = (entries: number): ResultSummary => ({
      result_kind: "review_envelope",
      schema: "mstar.review/v1",
      verdict: "ship it",
      score_pct: 90,
      findings: { "must-fix": 0, "should-fix": 0, "may-fix": 0, nit: 0 },
      coverage: {
        seatsTotal: entries + 1,
        seatsCompleted: 1,
        stoppedReason: "cap",
        unreviewed: Array.from({ length: entries }, (_, index) => ({
          seat: `seat-${index}`,
          // Long scopes leave the trimming loop a shallow slack margin.
          scope: `["src/${"p".repeat(200)}-${index}.ts"]`,
          reason: "cap",
        })),
      },
      budget: null,
      applied_model: null,
      bytes: 1,
      sha256: "a".repeat(64),
      exit_code: 0,
      omitted: ["applied_model"],
      omission_complete: true,
    });

    let sawOverflow = false;
    for (const entries of [20, 24, 28, 32, 36, 40]) {
      const bounded = await boundResultSummary(base(entries));
      const bytes = encoder.encode(JSON.stringify(bounded)).byteLength;
      expect(bytes).toBeLessThanOrEqual(4_096);
      if (bounded.omission_complete === false) {
        sawOverflow = true;
        expect(bounded.omitted.some((entry) => /^u:\+\d+:[0-9a-f]{12}$/.test(entry))).toBe(true);
      }
    }
    expect(sawOverflow).toBe(true);
  });

  test("all cleanup steps share one absolute bound on a stream failure", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    let stderrPulled = false;
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (stderrPulled) return new Promise<void>(() => {});
        stderrPulled = true;
        controller.enqueue(encoder.encode("phase one\n"));
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const stalled = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });
    const stdin = new WritableStream<Uint8Array>({
      write() {
        return new Promise<void>(() => {});
      },
    });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin,
        stdout: stalled(),
        stderr,
        exitCode: Promise.reject(new Error("exit socket closed")),
        output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
      };
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    jest.useFakeTimers();
    try {
      // Mirrors sandbox.ts CANCEL_BOUND_MS: the ONE cleanup budget.
      const cleanupBoundMs = 1_000;
      let settled = false;
      const pendingRead = sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { stdin: "{}", deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-28", redact: [] },
      );
      void pendingRead.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const flush = async (): Promise<void> => {
        for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
      };
      await flush();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(cleanupBoundMs - 1);
      await flush();
      expect(settled).toBe(false);
      // Exactly ONE bound after the failure: the stderr drain, stdin release
      // and reader cancellation all share it, so the run settles here.
      jest.advanceTimersByTime(1);
      await flush();
      expect(settled).toBe(true);
      const read = await pendingRead;
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(read.cause).toMatch(/exit socket closed/);
      const forwarded = parseForwarded(lines);
      const lost = forwarded.find((event) => event.event === "runner_exec_lost");
      expect(String(lost!.recent_stderr)).toContain("phase one");
    } finally {
      jest.useRealTimers();
      log.mockRestore();
    }
  }, 10_000);

  test("a runner heartbeat is forwarded as its own event", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const heartbeat = JSON.stringify({ event: "runner_heartbeat", elapsed_ms: 30_000, level: "quick" });
    const seat = JSON.stringify({ event: "review_progress", seat: "s", status: "running", requests: 1, tool_count: 0 });
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${heartbeat}\n${seat}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-29", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const forwarded = parseForwarded(lines);
      const heartbeats = forwarded.filter((event) => event.event === "runner_heartbeat");
      expect(heartbeats).toHaveLength(1);
      expect(String(heartbeats[0]!.line)).toContain("runner_heartbeat");
      const seatProgress = forwarded.filter((event) => event.event === "runner_progress");
      expect(seatProgress).toHaveLength(1);
      expect(String(seatProgress[0]!.line)).toContain('"review_progress"');
      expect(forwarded.filter((event) => event.event === "runner_stderr")).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test("seat progress exhaustion does not starve runner heartbeats", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const seatLines = Array.from({ length: 150 }, (_, index) =>
      JSON.stringify({ event: "review_progress", seat: "s", status: "running", requests: index, tool_count: 0 }),
    );
    const heartbeat = JSON.stringify({ event: "runner_heartbeat", elapsed_ms: 30_000, level: "quick" });
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${[...seatLines, heartbeat].join("\n")}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-30", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const all = parseForwarded(lines);
      const forwarded = all.filter((event) => event.event === "runner_progress");
      expect(forwarded.filter((event) => String(event.line).includes('"review_progress"'))).toHaveLength(100);
      expect(all.filter((event) => event.event === "runner_heartbeat")).toHaveLength(1);
      expect(all.filter((event) => event.event === "runner_progress_capped")).toHaveLength(1);
      expect(all.filter((event) => event.event === "runner_heartbeat_capped")).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test("runner heartbeats have their own 60-line budget", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    const heartbeats = Array.from({ length: 100 }, (_, index) =>
      JSON.stringify({ event: "runner_heartbeat", elapsed_ms: index * 30_000, level: "quick" }),
    );
    const seat = JSON.stringify({ event: "review_progress", seat: "s", status: "running", requests: 1, tool_count: 0 });
    installPaidExec(container, () =>
      streamedProcess([], streamOf([encoder.encode(`${[...heartbeats, seat].join("\n")}\n`)]), Promise.resolve(0)),
    );
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    try {
      const read = await sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-31", redact: [] },
      );
      if (read.kind !== "ran") throw new Error(`expected ran, got ${read.kind}`);
      const all = parseForwarded(lines);
      expect(all.filter((event) => event.event === "runner_heartbeat")).toHaveLength(60);
      expect(all.filter((event) => event.event === "runner_heartbeat_capped")).toHaveLength(1);
      // The seat budget is independent, so a seat line after the heartbeat cap
      // still forwards as runner_progress.
      const seatProgress = all.filter((event) => event.event === "runner_progress");
      expect(seatProgress.filter((event) => String(event.line).includes('"review_progress"'))).toHaveLength(1);
      expect(all.filter((event) => event.event === "runner_progress_capped")).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test("the stdin abort starts even when the cleanup deadline is already spent", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    let abortRequested = false;
    let writeSettled = false;
    let settleWrite: () => void = () => {};
    const stdin = {
      getWriter() {
        return {
          write() {
            const pending = new Promise<void>((resolve) => {
              settleWrite = resolve;
            });
            void pending.then(() => {
              writeSettled = true;
            });
            return pending;
          },
          close: async () => {},
          abort: async () => {
            abortRequested = true;
            settleWrite();
          },
          releaseLock: () => {},
        };
      },
    } as unknown as WritableStream<Uint8Array>;
    const stalled = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin,
        stdout: stalled(),
        stderr: stalled(),
        exitCode: Promise.reject(new Error("exit socket closed")),
        output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
      };
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.stringify(line));
    });
    jest.useFakeTimers();
    try {
      const cleanupBoundMs = 1_000;
      let settled = false;
      const pendingRead = sandbox.runMarked(
        MARKER,
        shellCommand("bun runner.ts"),
        { stdin: "{}", deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "att-32", redact: [] },
      );
      void pendingRead.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const flush = async (): Promise<void> => {
        for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
      };
      await flush();
      jest.advanceTimersByTime(cleanupBoundMs);
      await flush();
      expect(settled).toBe(true);
      // The deadline is spent when releaseStdin runs, but the abort must still
      // be REQUESTED and the pending credential write must settle.
      expect(abortRequested).toBe(true);
      expect(writeSettled).toBe(true);
      const read = await pendingRead;
      if (read.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${read.kind}`);
      expect(parseForwarded(lines).filter((event) => event.event === "runner_exec_lost")).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      log.mockRestore();
    }
  }, 10_000);

  test("a non-paid exec keeps the buffered path and forwards nothing", async () => {
    reset();
    const { sandbox, container } = makeDo(true);
    markerBytes = MARKER;
    let outputCalls = 0;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      if ((cmd[cmd.length - 1] ?? "").includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({ stdout: bytes(MARKER), stderr: new ArrayBuffer(0), exitCode: 0 }),
        };
      }
      return {
        stdin: null,
        output: async () => {
          outputCalls += 1;
          return { stdout: bytes("ok"), stderr: bytes("warn"), exitCode: 0 };
        },
      };
    });
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const read = await sandbox.runMarked(MARKER, shellCommand("cat result"), {
        deadlineEpochMs: Date.now() + 60_000,
      });
      expect(read).toEqual({ kind: "ran", stdout: "ok", stderr: "warn", exitCode: 0 });
      expect(outputCalls).toBe(1);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe("SandboxV1 process observation", () => {
  const ATTEMPT_DIR = "/tmp/mstar-process/att-1";
  const ATTEMPT_MARKER = "mstar.review-attempt/v1:att-1\n";

  const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

  /** The container answers the marker read and the probe; nothing else runs. */
  function installProbe(
    container: FakeContainer,
    probe: (command: string) => { stdout: string; exitCode: number },
  ): void {
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) {
        return {
          stdin: null,
          output: async () => ({
            stdout: markerBytes === null ? new ArrayBuffer(0) : bytes(markerBytes),
            stderr: new ArrayBuffer(0),
            exitCode: markerBytes === null ? 3 : 0,
          }),
        };
      }
      const answer = probe(line);
      return {
        stdin: null,
        output: async () => ({ stdout: bytes(answer.stdout), stderr: new ArrayBuffer(0), exitCode: answer.exitCode }),
      };
    });
  }

  async function observe(opts: { deadlineEpochMs?: number; redact?: readonly string[] } = {}) {
    const { sandbox, container } = makeDo(true);
    return {
      sandbox,
      container,
      observe: () =>
        sandbox.observeProcess(ATTEMPT_MARKER, "att-1", {
          deadlineEpochMs: opts.deadlineEpochMs ?? Date.now() + 60_000,
          ...(opts.redact === undefined ? {} : { redact: opts.redact }),
        }),
    };
  }

  test("a live process on the recorded boot is running and never starts a container", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { container, observe: run } = await observe();
    installProbe(container, () => ({
      stdout: `boot=boot-a\npid=4242\nstarted=1700000000000\nstate=running\nout=${b64("seat 1 done\n")}\nerr=${b64("")}\n`,
      exitCode: 0,
    }));

    expect(await run()).toEqual({
      state: "running",
      pid: 4242,
      bootId: "boot-a",
      startedAt: 1_700_000_000_000,
      launchNonce: null,
      exitCode: null,
      lastOutputAtMs: null,
      stdoutTail: "seat 1 done\n",
      stderrTail: "",
      complete: false,
    });
    expect(startCalls).toEqual([]);
    // The probe reads THIS attempt's own directory, never a shared one.
    expect(execCalls.at(-1)!.cmd.at(-1)).toContain(`dir=${ATTEMPT_DIR};`);
  });

  test("a recorded exit code is exited and complete, whatever the tails hold", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { container, observe: run } = await observe();
    installProbe(container, () => ({
      stdout: `boot=boot-a\npid=4242\nstarted=1700000000001\nexit=0\nout=${b64('{"schema":"mstar.review/v1"}')}\nerr=${b64("warn\n")}\n`,
      exitCode: 0,
    }));

    expect(await run()).toEqual({
      state: "exited",
      pid: 4242,
      bootId: "boot-a",
      startedAt: 1_700_000_000_001,
      launchNonce: null,
      exitCode: 0,
      lastOutputAtMs: null,
      stdoutTail: '{"schema":"mstar.review/v1"}',
      stderrTail: "warn\n",
      complete: true,
    });
    expect(startCalls).toEqual([]);
  });

  test("a process gone without an exit code is lost, and its tail is preserved", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { container, observe: run } = await observe();
    installProbe(container, () => ({
      stdout: `boot=boot-a\npid=4242\nstarted=1700000000002\nstate=lost\nout=${b64("half a line")}\n`,
      exitCode: 0,
    }));

    expect(await run()).toEqual({
      state: "lost",
      pid: 4242,
      bootId: "boot-a",
      startedAt: 1_700_000_000_002,
      launchNonce: null,
      exitCode: null,
      lastOutputAtMs: null,
      stdoutTail: "half a line",
      stderrTail: null,
      complete: false,
    });
  });

  test("a process on another boot is unavailable: a reused PID never inherits this attempt", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { container, observe: run } = await observe();
    installProbe(container, () => ({ stdout: "", exitCode: 6 }));

    expect(await run()).toEqual({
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
    expect(container.start).not.toHaveBeenCalled();
  });

  test("a probe that cannot read the evidence, or contradicts itself, is unavailable", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { container, observe: run } = await observe();
    installProbe(container, () => ({ stdout: "", exitCode: 4 }));
    expect((await run()).state).toBe("unavailable");

    // Neither an exit code nor a liveness answer: the evidence states nothing.
    installProbe(container, () => ({ stdout: "boot=boot-a\npid=4242\nstarted=1700000000003\n", exitCode: 0 }));
    expect((await run()).state).toBe("unavailable");
  });

  test("the returned tails are redacted and cut at their byte bound", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { container, observe: run } = await observe();
    installProbe(container, () => ({
      stdout: `boot=boot-a\npid=4242\nstarted=1700000000004\nstate=running\nout=${b64(`${"x".repeat(10_000)}TAIL`)}\nerr=${b64("token sk-live-abcdef1234567890\n")}\n`,
      exitCode: 0,
    }));

    const observed = await run();
    expect(Buffer.byteLength(observed.stdoutTail!, "utf8")).toBeLessThanOrEqual(PROCESS_TAIL_MAX_BYTES);
    expect(observed.stdoutTail!.endsWith("TAIL")).toBe(true);
    expect(observed.stderrTail).toBe("token [REDACTED]\n");
  });

  test("an unshaped exact credential never survives in a returned tail", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const credential = "providerkey9a1fbc";
    const { container, observe: run } = await observe({ redact: [credential] });
    installProbe(container, () => ({
      stdout: `boot=boot-a\npid=4242\nstarted=1700000000005\nstate=running\nout=${b64("")}\nerr=${b64(`token ${credential} rejected\n`)}\n`,
      exitCode: 0,
    }));

    const observed = await run();
    expect(observed.stderrTail).not.toContain(credential);
    expect(observed.stderrTail).toBe("token [REDACTED] rejected\n");
  });

  test("a credential straddling the tail boundary is redacted, never half-returned", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const credential = "boundarycredential9f3a2b7c";
    // The log's last 4096 bytes start INSIDE the credential (16 chars before
    // its end fall outside the plain tail), so a tail read without overlap
    // would return the credential's suffix.
    const log = `${"x".repeat(4_000)}${credential}${"y".repeat(PROCESS_TAIL_MAX_BYTES - 10)}`;
    const retain = PROCESS_TAIL_MAX_BYTES + credential.length + "[REDACTED]".length;
    const { container, observe: run } = await observe({ redact: [credential] });
    installProbe(container, () => ({
      stdout: `boot=boot-a\npid=7\nstarted=1700000000006\nstate=running\nout=${b64(log.slice(log.length - retain))}\n`,
      exitCode: 0,
    }));

    const tail = (await run()).stdoutTail!;
    expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(PROCESS_TAIL_MAX_BYTES);
    expect(tail).not.toContain(credential);
    expect(tail).not.toContain(credential.slice(0, 10));
    expect(tail).not.toContain(credential.slice(-10));
  });

  test("a spent deadline reads nothing at all: observation gets no budget of its own", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const { observe: run } = await observe({ deadlineEpochMs: Date.now() - 1 });

    expect((await run()).state).toBe("unavailable");
    expect(execCalls).toEqual([]);
  });

  test("a stopped slot, and a foreign marker, are unavailable without starting anything", async () => {
    reset();
    markerBytes = ATTEMPT_MARKER;
    const stopped = makeDo(false);
    expect((await stopped.sandbox.observeProcess(ATTEMPT_MARKER, "att-1", { deadlineEpochMs: Date.now() + 60_000 })).state).toBe(
      "unavailable",
    );
    expect(startCalls).toEqual([]);
    expect(execCalls).toEqual([]);

    markerBytes = "mstar.review-attempt/v1:someone-else\n";
    const live = makeDo(true);
    expect((await live.sandbox.observeProcess(ATTEMPT_MARKER, "att-1", { deadlineEpochMs: Date.now() + 60_000 })).state).toBe(
      "unavailable",
    );
    expect(startCalls).toEqual([]);
    // The marker proof is the ONLY thing that ran.
    expect(execCalls).toHaveLength(1);
  });
});

describe("SandboxV1 detached paid exec", () => {
  type DetachedEvent = { type: string; payload: Record<string, unknown> };
  type DetachedProcessDouble = {
    stdin: null;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exitCode: Promise<number>;
    pid: number;
    kill: Mock<(signal?: number) => void>;
    output: () => Promise<never>;
  };

  function bufferedAnswer(stdout: string, exitCode = 0) {
    return {
      stdin: null,
      output: async () => ({ stdout: bytes(stdout), stderr: new ArrayBuffer(0), exitCode }),
    };
  }

  let pending: Promise<unknown>[] = [];

  function makeDetachedDo(
    opts: { running?: boolean; sendEvent?: (event: DetachedEvent) => Promise<void> } = {},
  ) {
    reset();
    pending = [];
    containerRunning = opts.running ?? true;
    const container = makeContainer();
    const sendEvent = mock(async (event: DetachedEvent) => {
      if (opts.sendEvent !== undefined) await opts.sendEvent(event);
    });
    const get = mock(async (_id: string) => ({ sendEvent }));
    const ctx = {
      container,
      storage: { get: async () => undefined, put: async () => {} },
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };
    const sandbox = new SandboxV1(ctx as never, { REVIEW_WORKFLOW: { get } }) as unknown as ReviewSandbox;
    return { sandbox, container, sendEvent, get };
  }

  function gatedProcess(
    gate: Promise<void>,
    exitCode: Promise<number>,
    kill: Mock<(signal?: number) => void>,
    chunks: { stdout?: Uint8Array[]; stderr?: Uint8Array[] } = {},
  ): DetachedProcessDouble {
    const stream = (sent: Uint8Array[] | undefined) =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          await gate;
          for (const chunk of sent ?? []) controller.enqueue(chunk);
          controller.close();
        },
      });
    return {
      stdin: null,
      stdout: stream(chunks.stdout),
      stderr: stream(chunks.stderr),
      exitCode,
      pid: 4242,
      kill,
      output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
    };
  }

  test("runDetached returns started while the paid exec is still open, lets observeProcess answer, announces runner-settled on drain and hands the run to takeRun once", async () => {
    const { sandbox, container, sendEvent, get } = makeDetachedDo();
    markerBytes = MARKER;
    const gate = Promise.withResolvers<void>();
    const exitCode = Promise.withResolvers<number>();
    const kill = mock((_signal?: number) => {});
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") {
        return gatedProcess(gate.promise, exitCode.promise, kill, {
          stdout: [encoder.encode('{"schema":"mstar.review/v1"}')],
        });
      }
      return bufferedAnswer("boot=boot-a\npid=4242\nstarted=1700000000000\nstate=running\n");
    });

    const started = await sandbox.runDetached!(
      MARKER,
      shellCommand("bun run runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "attempt-1", redact: [], launchNonce: "nonce-detached-1" },
    );
    expect(started).toEqual({ kind: "started", pid: 4242 });

    const observed = await sandbox.observeProcess(MARKER, "attempt-1", {
      deadlineEpochMs: Date.now() + 5_000,
    });
    expect(observed.state).toBe("running");
    expect(
      execCalls.some((call) => (call.cmd.at(-1) ?? "").includes("dir=/tmp/mstar-process/attempt-1;")),
    ).toBe(true);
    expect(sendEvent).not.toHaveBeenCalled();

    gate.resolve();
    exitCode.resolve(0);
    await Promise.all(pending);

    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![0]).toBe("attempt-1");
    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(sendEvent.mock.calls[0]![0]).toEqual({
      type: "runner-settled",
      payload: { outcome: "settled", source: "sandbox", kind: "ran", exitCode: 0 },
    });
    expect(await sandbox.takeRun!(MARKER, "attempt-1")).toMatchObject({
      kind: "ran",
      stdout: '{"schema":"mstar.review/v1"}',
      stderr: "",
      exitCode: 0,
    });
    expect(await sandbox.takeRun!(MARKER, "attempt-1")).toEqual({ kind: "absent" });
    expect(container.signal.mock.calls.length).toBe(0);
    expect(container.monitor.mock.calls.length).toBe(0);
  });

  test("runDetached answers the open-time refusals with runMarked's shapes and starts no drain", async () => {
    const observe = { attemptId: "attempt-1", redact: [] };

    {
      const { sandbox } = makeDetachedDo();
      markerBytes = MARKER;
      const result = await sandbox.runDetached!(
        MARKER,
        shellCommand("bun run runner.ts"),
        { deadlineEpochMs: Date.now() - 1 },
        observe,
      );
      expect(result).toMatchObject({ kind: "deadline-spent" });
      expect(pending).toEqual([]);
    }
    {
      const { sandbox } = makeDetachedDo();
      markerBytes = "mstar.review-attempt/v1:someone-else\n";
      const result = await sandbox.runDetached!(
        MARKER,
        shellCommand("bun run runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        observe,
      );
      expect(result).toEqual({ kind: "marker-mismatch" });
      expect(pending).toEqual([]);
    }
    {
      const { sandbox } = makeDetachedDo();
      markerBytes = MARKER;
      expect(await sandbox.destroyMarked(MARKER, { kind: "retained" })).toBe("destroyed");
      const result = await sandbox.runDetached!(
        MARKER,
        shellCommand("bun run runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        observe,
      );
      expect(result).toEqual({ kind: "retired" });
      expect(pending).toEqual([]);
    }
    {
      const { sandbox } = makeDetachedDo({ running: false });
      const result = await sandbox.runDetached!(
        MARKER,
        shellCommand("bun run runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        observe,
      );
      expect(result).toEqual({ kind: "not-running" });
      expect(pending).toEqual([]);
      expect(startCalls).toEqual([]);
    }
    {
      const { sandbox, container } = makeDetachedDo();
      markerBytes = MARKER;
      container.exec = mock(async (cmd: string[]) => {
        execCalls.push({ cmd });
        const line = cmd[cmd.length - 1] ?? "";
        if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
        throw new Error("exec transport closed");
      });
      const result = await sandbox.runDetached!(
        MARKER,
        shellCommand("bun run runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        observe,
      );
      if (result.kind !== "reply-lost") throw new Error(`expected reply-lost, got ${result.kind}`);
      expect(result).toMatchObject({ kind: "reply-lost", evidence: null });
      expect(String(result.cause)).toContain("exec transport closed");
      expect(pending).toEqual([]);
      expect(await sandbox.takeRun!(MARKER, "attempt-1")).toEqual({ kind: "absent" });
    }
  });

  test("a preempted drain announces nothing and takeRun answers absent", async () => {
    const { sandbox, container, sendEvent } = makeDetachedDo();
    markerBytes = MARKER;
    const USAGE = '{"total":1}';
    const gate = Promise.withResolvers<void>();
    const exitCode = Promise.withResolvers<number>();
    const kill = mock((signal?: number) => {
      if (signal === 15) exitCode.resolve(143);
    });
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") return gatedProcess(gate.promise, exitCode.promise, kill);
      if (line.includes("review-token-usage.json")) return bufferedAnswer(`${USAGE}\n0\n`);
      throw new Error(`unexpected command: ${line.slice(0, 60)}`);
    });

    await sandbox.runDetached!(
      MARKER,
      shellCommand("bun run runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "attempt-1", redact: [], launchNonce: "nonce-preempt-1" },
    );
    const outcome = await sandbox.preempt!(MARKER, "attempt-1", { graceMs: 1_000 });
    expect(outcome).toMatchObject({ kind: "preempted", mode: "exec-kill", exitCode: 143 });

    gate.resolve();
    await Promise.all(pending);
    expect(sendEvent).not.toHaveBeenCalled();
    expect(await sandbox.takeRun!(MARKER, "attempt-1")).toEqual({ kind: "absent" });
  });

  test("a drain that throws announces lost with its cause", async () => {
    const { sandbox, container, sendEvent } = makeDetachedDo();
    markerBytes = MARKER;
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") {
        return {
          stdin: null,
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error("the runner stream broke"));
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
          exitCode: Promise.withResolvers<number>().promise,
          pid: 4242,
          kill: mock(() => {}),
          output: () => Promise.reject(new Error("the paid exec must stream, not buffer")),
        };
      }
      throw new Error(`unexpected command: ${line.slice(0, 60)}`);
    });

    await sandbox.runDetached!(
      MARKER,
      shellCommand("bun run runner.ts"),
      { deadlineEpochMs: Date.now() + 60_000 },
      { attemptId: "attempt-1", redact: [] },
    );
    await Promise.all(pending);

    expect(sendEvent).toHaveBeenCalledTimes(1);
    const event = sendEvent.mock.calls[0]![0];
    expect(event.type).toBe("runner-settled");
    expect(event.payload).toMatchObject({ outcome: "lost", source: "sandbox" });
    expect(String(event.payload.cause)).toContain("the runner stream broke");
    expect((await sandbox.takeRun!(MARKER, "attempt-1")).kind).toBe("reply-lost");
  });

  test("sendEvent failure never rejects the drain", async () => {
    const { sandbox, container, sendEvent } = makeDetachedDo({
      sendEvent: async () => {
        throw new Error("workflow unavailable");
      },
    });
    markerBytes = MARKER;
    const kill = mock((_signal?: number) => {});
    const gate = Promise.withResolvers<void>();
    const exitCode = Promise.withResolvers<number>();
    container.exec = mock(async (cmd: string[]) => {
      execCalls.push({ cmd });
      const line = cmd[cmd.length - 1] ?? "";
      if (line.includes("/tmp/mstar-review-attempt")) return bufferedAnswer(MARKER);
      if (line === "bun run runner.ts") {
        return gatedProcess(gate.promise, exitCode.promise, kill, { stdout: [encoder.encode("ok")] });
      }
      throw new Error(`unexpected command: ${line.slice(0, 60)}`);
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await sandbox.runDetached!(
        MARKER,
        shellCommand("bun run runner.ts"),
        { deadlineEpochMs: Date.now() + 60_000 },
        { attemptId: "attempt-1", redact: [] },
      );
      gate.resolve();
      exitCode.resolve(0);
      await Promise.all(pending);

      expect(sendEvent).toHaveBeenCalledTimes(1);
      const warnings = warn.mock.calls.map((call) => call[0] as Record<string, unknown>);
      expect(
        warnings.some(
          (entry) =>
            entry.event === "runner_settled_announce_failed" &&
            entry.attempt_id === "attempt-1" &&
            String(entry.cause).includes("workflow unavailable"),
        ),
      ).toBe(true);
      expect(await sandbox.takeRun!(MARKER, "attempt-1")).toMatchObject({
        kind: "ran",
        stdout: "ok",
        exitCode: 0,
      });
      // The drain cleared the active handle: a later preempt no longer kills it.
      await sandbox.preempt!(MARKER, "attempt-1", { graceMs: 1 });
      expect(kill).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("SandboxV1 process probe lastOutputAtMs", () => {
  test("lastOutputAtMs: the probe emits out_mtime only when date -r answers, and parseProbe maps it", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-probe-"));
    const shim = mkdtempSync(join(tmpdir(), "mstar-probe-bin-"));
    const shimNoDate = mkdtempSync(join(tmpdir(), "mstar-probe-bin-nodate-"));
    try {
      writeFileSync(join(dir, "boot"), "boot-host");
      writeFileSync(join(dir, "pid"), String(process.pid));
      writeFileSync(join(dir, "started"), "1700000000000");
      writeFileSync(join(dir, "stderr"), "heartbeat\n");
      const catShim = join(shim, "cat");
      writeFileSync(
        catShim,
        `#!/bin/sh\nif [ "$1" = "/proc/sys/kernel/random/boot_id" ]; then printf 'boot-host'; exit 0; fi\nexec /bin/cat "$@"\n`,
        { mode: 0o755 },
      );
      symlinkSync(catShim, join(shimNoDate, "cat"));
      for (const name of ["tail", "base64", "tr"]) {
        const found = Bun.which(name);
        if (found === null) throw new Error(`missing host command ${name}`);
        symlinkSync(found, join(shim, name));
        symlinkSync(found, join(shimNoDate, name));
      }
      const datePath = Bun.which("date");
      if (datePath === null) throw new Error("missing host command date");
      symlinkSync(datePath, join(shim, "date"));

      const runProbe = (path: string) =>
        Bun.spawnSync(["/bin/sh", "-c", `dir=${dir}; max=${PROCESS_TAIL_MAX_BYTES}\n${PROCESS_PROBE_WRAPPER}`], {
          env: { PATH: path },
        });
      const withDate = runProbe(shim);
      expect(withDate.exitCode).toBe(0);
      const emitted = withDate.stdout.toString();
      const match = /^out_mtime=(\d+)$/m.exec(emitted);
      expect(match).not.toBeNull();
      const seconds = Number(match![1]);
      expect(seconds).toBeGreaterThan(0);
      const parsed = parseProbe(emitted);
      expect(parsed).not.toBeNull();
      expect(parsed!.lastOutputAtMs).toBe(seconds * 1000);

      const withoutDate = runProbe(shimNoDate);
      expect(withoutDate.exitCode).toBe(0);
      const noDateOut = withoutDate.stdout.toString();
      expect(noDateOut).not.toContain("out_mtime=");
      expect(parseProbe(noDateOut)!.lastOutputAtMs).toBeNull();

      const nonNumeric = emitted.replace(/^out_mtime=.*$/m, "out_mtime=not-a-number");
      expect(parseProbe(nonNumeric)!.lastOutputAtMs).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(shim, { recursive: true, force: true });
      rmSync(shimNoDate, { recursive: true, force: true });
    }
  });
});

describe("SandboxV1 process evidence launch", () => {
  /** The launcher's argv contract: $1 dir, $2 command, $3 log bound, $4 result cap, $5 launch nonce. */
  const launcher = (dir: string, command: string, max: number, cap: number, nonce = "nonce-launch-1"): string[] => [
    "/bin/sh",
    "-c",
    PROCESS_EVIDENCE_WRAPPER,
    "mstar-evidence",
    dir,
    command,
    String(max),
    String(cap),
    nonce,
  ];

  test("the launcher streams the child's bytes and publishes PID, start, logs, result and an atomic exit code", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-"));
    try {
      const result = Bun.spawnSync(
        launcher(
          dir,
          "printf 'out-line'; printf 'err-line' >&2; exit 7",
          PROCESS_LOG_MAX_BYTES,
          PROCESS_RESULT_MAX_BYTES,
        ),
      );

      // Byte-exact pass-through: the paid result envelope rides stdout.
      expect(result.exitCode).toBe(7);
      expect(result.stdout.toString()).toBe("out-line");
      expect(result.stderr.toString()).toBe("err-line");

      // Both logs are byte-exact copies of the child's streams.
      expect(readFileSync(join(dir, "stdout"), "utf8")).toBe("out-line");
      expect(readFileSync(join(dir, "stderr"), "utf8")).toBe("err-line");
      expect(readFileSync(join(dir, "result"), "utf8")).toBe("out-line");
      expect(readFileSync(join(dir, "exit"), "utf8")).toBe("7");
      // The launch identity this evidence belongs to.
      expect(readFileSync(join(dir, "launch-nonce"), "utf8")).toBe("nonce-launch-1");
      expect(Number(readFileSync(join(dir, "pid"), "utf8"))).toBeGreaterThan(0);
      expect(Number(readFileSync(join(dir, "started"), "utf8"))).toBeGreaterThan(0);
      // Every published fact is renamed into place; no partial file remains.
      expect(readdirSync(dir).filter((name) => name.endsWith(".part"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a fast burst leaves a bounded log while the caller and the result document get every byte", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-burst-"));
    try {
      // No sleeps: the child outruns any periodic sweep, so the bound must be
      // enforced BY the writer, not after it.
      const result = Bun.spawnSync(
        launcher(
          dir,
          "i=0; while [ $i -lt 2000 ]; do printf 'row-%04d-xxxxxxxx\\n' \"$i\"; i=$((i+1)); done; printf END",
          1024,
          PROCESS_RESULT_MAX_BYTES,
        ),
      );

      expect(result.stdout.toString().startsWith("row-0000-xxxxxxxx\n")).toBe(true);
      expect(result.stdout.toString().endsWith("END")).toBe(true);

      const log = readFileSync(join(dir, "stdout"), "utf8");
      expect(Buffer.byteLength(log, "utf8")).toBeLessThanOrEqual(1024);
      // The NEWEST bytes survive the bound; the oldest are what got cut.
      expect(log.endsWith("END")).toBe(true);

      const document = readFileSync(join(dir, "result"));
      expect(document.length).toBe(Buffer.byteLength(result.stdout.toString(), "utf8"));
      expect(document.toString("utf8").endsWith("END")).toBe(true);
      expect(readFileSync(join(dir, "exit"), "utf8")).toBe("0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sustained output stays bounded across many writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-sustained-"));
    try {
      const result = Bun.spawnSync(
        launcher(
          dir,
          "i=0; while [ $i -lt 120 ]; do printf 'tick-%03d-yyyyyyyy\\n' \"$i\"; i=$((i+1)); sleep 0.01; done; printf END",
          1024,
          PROCESS_RESULT_MAX_BYTES,
        ),
      );

      expect(result.stdout.toString().endsWith("END")).toBe(true);
      const log = readFileSync(join(dir, "stdout"), "utf8");
      expect(Buffer.byteLength(log, "utf8")).toBeLessThanOrEqual(1024);
      expect(log.endsWith("END")).toBe(true);
      expect(readFileSync(join(dir, "result"), "utf8").endsWith("END")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a lost downstream reader cannot kill the child, and its evidence still lands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-lost-"));
    try {
      const proc = Bun.spawn(
        launcher(
          dir,
          'i=0; while [ $i -lt 20 ]; do echo "line-$i"; i=$((i+1)); sleep 0.05; done; echo DONE',
          PROCESS_LOG_MAX_BYTES,
          PROCESS_RESULT_MAX_BYTES,
        ),
        { stdout: "pipe", stderr: "pipe" },
      );
      // The lost reply: the consumer of the child's output disappears.
      await proc.stdout.cancel();
      await proc.stderr.cancel();

      expect(await proc.exited).toBe(0);
      // The child ran to completion AFTER the disconnect, not a SIGPIPE death.
      expect(readFileSync(join(dir, "exit"), "utf8")).toBe("0");
      expect(readFileSync(join(dir, "stdout"), "utf8")).toContain("line-19\n");
      expect(readFileSync(join(dir, "stdout"), "utf8")).toContain("DONE");
      expect(readFileSync(join(dir, "result"), "utf8")).toContain("DONE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stream past the result cap is marked uncollectible instead of truncated", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-overflow-"));
    try {
      const result = Bun.spawnSync(
        launcher(
          dir,
          "i=0; while [ $i -lt 40 ]; do printf xxxxxxxxxx; i=$((i+1)); done; printf END",
          PROCESS_LOG_MAX_BYTES,
          100,
        ),
      );

      // The caller's stream is still complete and byte-exact.
      expect(result.stdout.toString().endsWith("END")).toBe(true);
      // The DOCUMENT is not: no `result`, an explicit overflow fact instead.
      expect(readdirSync(dir)).not.toContain("result");
      expect(Number(readFileSync(join(dir, "result.overflow"), "utf8"))).toBe(101);
      expect(readFileSync(join(dir, "exit"), "utf8")).toBe("0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unterminated multi-megabyte line is bounded live and complete afterwards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-nonl-"));
    try {
      // 300 KB with NO newline, then a pause, then the tail: the log must be
      // bounded WHILE the child runs (no whole-line buffering anywhere).
      const proc = Bun.spawn(
        launcher(
          dir,
          "head -c 300000 /dev/zero | tr '\\0' x; sleep 0.7; printf END",
          1024,
          PROCESS_RESULT_MAX_BYTES,
        ),
        { stdout: "pipe", stderr: "pipe" },
      );
      // A real consumer: the pipes must be drained or the launcher's tee would
      // block on a full pipe and stall the child — this test asserts evidence
      // liveness, not that a stalled reader is survivable (the disconnect case
      // covers that).
      const drained = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);

      let observedWhileRunning: number | null = null;
      // A real subprocess writes the file, so fake timers cannot drive it; the
      // loop exits on the FIRST non-empty read (typically one or two 25 ms
      // ticks) instead of waiting out a fixed delay.
      for (let tick = 0; tick < 80 && observedWhileRunning === null; tick += 1) {
        await Bun.sleep(25);
        const log = join(dir, "stdout");
        if (existsSync(log)) {
          const size = readFileSync(log).length;
          if (size > 0) observedWhileRunning = size;
        }
      }
      expect(await proc.exited).toBe(0);
      const [streamed] = await drained;
      expect(observedWhileRunning).not.toBeNull();
      // During the run the persisted evidence was already non-empty and inside
      // the writer's hard ceiling: its bound plus ONE 64 KiB chunk, which is the
      // most a trim can be behind an append.
      expect(observedWhileRunning!).toBeGreaterThan(0);
      expect(observedWhileRunning!).toBeLessThanOrEqual(1024 + 65_536);
      expect(streamed.length).toBe(300_003);

      const log = readFileSync(join(dir, "stdout"), "utf8");
      expect(Buffer.byteLength(log, "utf8")).toBeLessThanOrEqual(1024);
      expect(log.endsWith("END")).toBe(true);
      // After exit the COMPLETE document is there, byte-exact.
      const document = readFileSync(join(dir, "result"), "utf8");
      expect(document.length).toBe(300_003);
      expect(document.startsWith("x")).toBe(true);
      expect(document.endsWith("END")).toBe(true);
      expect(readFileSync(join(dir, "exit"), "utf8")).toBe("0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a schema-valid envelope past the Worker step limit is persisted whole, not marked overflow", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-bigenvelope-"));
    try {
      // A REAL ReviewOutput, not a synthetic blob: the review schema has no raw
      // length limit (summary_md / finding bodies are clamped only AFTER parse),
      // so a >1 MiB valid envelope must survive a lost reply intact.
      const envelope: ReviewOutput = {
        schema: "mstar.review/v1",
        verdict: "needs fixes",
        summary_md: "z".repeat(1_200_000),
        findings: [],
      };
      const serialized = JSON.stringify(envelope);
      // The fixture is only meaningful if the SAME parser accepts it, and if it
      // actually crosses the Worker's 1 MiB non-stream step ceiling.
      expect(parseReviewOutput(serialized).ok).toBe(true);
      expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(1_048_576);
      // The child emits it from disk: a 1.2 MB command string would be refused
      // by the exec argument bound long before this test could run.
      const envelopePath = join(dir, "envelope.json");
      writeFileSync(envelopePath, serialized);

      const result = Bun.spawnSync(
        launcher(dir, `cat '${envelopePath}'`, PROCESS_LOG_MAX_BYTES, PROCESS_RESULT_MAX_BYTES),
      );

      expect(result.exitCode).toBe(0);
      const document = readFileSync(join(dir, "result"), "utf8");
      expect(Buffer.byteLength(document, "utf8")).toBeGreaterThan(1_048_576);
      // Byte-for-byte: the caller's stream and the persisted document agree.
      expect(document).toBe(result.stdout.toString());
      expect(document).toBe(serialized);
      // The persisted artefact is itself a valid envelope — the runner parses
      // this document and applies capFindings / clampFindingSizes before the result
      // crosses the step boundary, exactly like the normal collect path.
      const recovered = parseReviewOutput(document);
      expect(recovered.ok).toBe(true);
      if (recovered.ok) expect(recovered.output.summary_md!.length).toBe(1_200_000);
      expect(readdirSync(dir)).not.toContain("result.overflow");
      // The diagnostic log stays bounded while carrying the newest bytes.
      expect(readFileSync(join(dir, "stdout")).length).toBeLessThanOrEqual(PROCESS_LOG_MAX_BYTES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The probe's own `running`/`lost` decision, executed with the evidence reads
   * it makes. The full probe cannot run on a host with no `/proc` boot identity,
   * so the suite drives the decision itself.
   */
  const livenessOf = (dir: string): string =>
    Bun.spawnSync([
      "/bin/sh",
      "-c",
      `dir=${dir}\npid=$(cat "$dir/pid" 2>/dev/null) || exit 4\n${PROCESS_LIVENESS_WRAPPER}`,
    ])
      .stdout.toString()
      .trim();

  test("a launcher still publishing is running, not lost, and its exit is collected after it commits", async () => {
    const attempt = `publish-${crypto.randomUUID()}`;
    const dir = join(PROCESS_DIR_ROOT, attempt);
    mkdirSync(dir, { recursive: true });
    let holder: Bun.Subprocess | null = null;
    try {
      // The child itself waits for the holder's ready file, so the FIFO writer
      // is already open when it writes its result: the launcher then still has
      // a copier to wait for, which is exactly the ordinary finalization window
      // a probe must not mistake for a lost process.
      const proc = Bun.spawn(
        launcher(
          dir,
          `while [ ! -e '${dir}/holder-ready' ]; do sleep 0.01; done; printf 'the paid result'`,
          PROCESS_LOG_MAX_BYTES,
          PROCESS_RESULT_MAX_BYTES,
          "nonce-publish-1",
        ),
        { stdout: "pipe", stderr: "pipe" },
      );
      const drained = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      // The holder blocks in its own shell on a control FIFO (no child inherits
      // the evidence fd), so releasing it closes the only remaining writer the
      // launcher's copier is waiting for.
      holder = Bun.spawn([
        "/bin/sh",
        "-c",
        `until [ -p '${dir}/out.fifo' ]; do sleep 0.01; done; mkfifo '${dir}/ctl.fifo'; ` +
          `exec 3> '${dir}/out.fifo'; : > '${dir}/holder-ready'; read _ < '${dir}/ctl.fifo'`,
      ]);

      // Condition waits, not fixed delays: the runner's own evidence appears and
      // its PID dies on its own schedule.
      if (Bun.spawnSync(["/bin/sh", "-c", `while [ ! -s '${dir}/pid' ]; do sleep 0.01; done`]).exitCode !== 0) {
        throw new Error("the launcher never recorded the runner PID");
      }
      const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      expect(pid).toBeGreaterThan(0);
      const publisher = Number(readFileSync(join(dir, "publisher"), "utf8"));
      expect(publisher).toBeGreaterThan(0);
      // Publication is owned by the launcher, never by the runner it started.
      expect(publisher).not.toBe(pid);
      expect(() => process.kill(publisher, 0)).not.toThrow();

      // Wait for the child to be gone while publication is still blocked.
      expect(Bun.spawnSync(["/bin/sh", "-c", `while kill -0 ${pid} 2>/dev/null; do sleep 0.01; done`]).exitCode).toBe(0);
      expect(existsSync(join(dir, "exit"))).toBe(false);
      // The decision keeps recovery polling instead of settling `lost`.
      expect(livenessOf(dir)).toBe("state=running");

      // Release the holder: the launcher's copier sees EOF and commits the
      // result and the exit code it was still finalizing.
      Bun.spawnSync(["/bin/sh", "-c", `printf 'go' > '${dir}/ctl.fifo'`]);
      expect(await proc.exited).toBe(0);
      await drained;
      holder = null;
      // The launcher published, then left: exit evidence now wins.
      expect(readFileSync(join(dir, "exit"), "utf8")).toBe("0");
      expect(() => process.kill(publisher, 0)).toThrow();
      // The same launch's document is collectible, nonce-bound.
      const read = Bun.spawnSync(["/bin/sh", "-c", processResultReadCommand(attempt, "nonce-publish-1")])
        .stdout.toString()
        .trimEnd();
      const at = read.lastIndexOf("\n");
      expect(read.slice(0, at)).toBe("the paid result");
      expect(read.slice(at + 1).trim()).toBe("0");
    } finally {
      holder?.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a dead publisher with no exit is lost; a live one is still running", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-evidence-liveness-"));
    try {
      // A PID that provably answered and is gone.
      const dead = Bun.spawnSync(["/bin/sh", "-c", "exit 0"]);
      expect(dead.exitCode).toBe(0);
      writeFileSync(join(dir, "pid"), String(dead.pid));
      writeFileSync(join(dir, "publisher"), String(dead.pid));
      expect(livenessOf(dir)).toBe("state=lost");
      // A launcher that can still finalize is not a lost process.
      writeFileSync(join(dir, "publisher"), String(process.pid));
      expect(livenessOf(dir)).toBe("state=running");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an exit committed during the probe is observed instead of lost, and its document collected", async () => {
    const attempt = `commit-race-${crypto.randomUUID()}`;
    const dir = join(PROCESS_DIR_ROOT, attempt);
    mkdirSync(dir, { recursive: true });
    try {
      // The runner is already gone. `publisher` is a FIFO so the test controls
      // the exact moment of the finalization: the publisher's open of the FIFO
      // only returns once the decision is READING it, i.e. after the probe's
      // first exit lookup has already found nothing.
      const dead = Bun.spawnSync(["/bin/sh", "-c", "exit 0"]);
      expect(dead.exitCode).toBe(0);
      writeFileSync(join(dir, "pid"), String(dead.pid));
      writeFileSync(join(dir, "launch-nonce"), "nonce-commit-race");
      writeFileSync(join(dir, "result"), "the paid result");
      expect(Bun.spawnSync(["mkfifo", join(dir, "publisher")]).exitCode).toBe(0);

      const publisher = Bun.spawn([
        "/bin/sh",
        "-c",
        // Rendezvous → publish the exit → hand over the now-dead publisher PID.
        `exec 3> '${dir}/publisher'; printf '0' > '${dir}/exit.part' && mv '${dir}/exit.part' '${dir}/exit'; printf %s ${dead.pid} >&3`,
      ]);
      // ONE invocation of the probe's decision, past its first exit lookup.
      const decision = Bun.spawnSync([
        "/bin/sh",
        "-c",
        `dir=${dir}\nmax=${PROCESS_TAIL_MAX_BYTES}\npid=$(cat "$dir/pid" 2>/dev/null) || exit 4\n` +
          `if [ -f "$dir/exit" ]; then printf 'exit=%s\\n' "$(cat "$dir/exit")"; else\n${PROCESS_LIVENESS_WRAPPER}\nfi`,
      ])
        .stdout.toString()
        .trim();
      expect(decision).toBe("exit=0");
      expect(decision).not.toContain("state=lost");
      expect(await publisher.exited).toBe(0);

      // The same attempt's document is collectible through the real bound read:
      // no second launch, no paid replay.
      const read = Bun.spawnSync(["/bin/sh", "-c", processResultReadCommand(attempt, "nonce-commit-race")])
        .stdout.toString()
        .trimEnd();
      const at = read.lastIndexOf("\n");
      expect(read.slice(0, at)).toBe("the paid result");
      expect(read.slice(at + 1).trim()).toBe("0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the probe refuses a directory it cannot read instead of guessing a state", () => {
    const result = Bun.spawnSync([
      "/bin/sh",
      "-c",
      `dir=/tmp/mstar-missing-${process.pid}; max=${PROCESS_TAIL_MAX_BYTES}\n${PROCESS_PROBE_WRAPPER}`,
    ]);
    expect(result.exitCode).toBe(4);
    expect(result.stdout.toString()).toBe("");
  });

  test("the recovery read returns a document only for the launch that wrote it", () => {
    const attempt = `read-${crypto.randomUUID()}`;
    const dir = join(PROCESS_DIR_ROOT, attempt);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "launch-nonce"), "nonce-this-launch");
      writeFileSync(join(dir, "result"), "the-document");
      // `<content>\n<flag>`, with the platform's `wc -c` padding trimmed — the
      // same normalization the production reader applies.
      const read = (nonce: string): { text: string; flag: string } => {
        const out = Bun.spawnSync(["/bin/sh", "-c", processResultReadCommand(attempt, nonce)])
          .stdout.toString()
          .trimEnd();
        const at = out.lastIndexOf("\n");
        return { text: out.slice(0, at), flag: out.slice(at + 1).trim() };
      };

      // This launch's nonce: the complete document plus the "fits" flag.
      expect(read("nonce-this-launch")).toEqual({ text: "the-document", flag: "0" });
      // Another launch's nonce, and a directory that records none: the absent
      // flag, never the document an earlier process left behind.
      expect(read("nonce-another-launch")).toEqual({ text: "", flag: BOUNDED_READ_ABSENT_FLAG });
      rmSync(join(dir, "launch-nonce"));
      expect(read("nonce-this-launch")).toEqual({ text: "", flag: BOUNDED_READ_ABSENT_FLAG });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SandboxV1 LLM proxy wiring", () => {
  type ProxyDoOptions = {
    storage?: Map<string, unknown>;
    sandboxId?: string;
    exports?: unknown;
    env?: Record<string, unknown>;
    interceptError?: Error;
    running?: boolean;
  };

  function makeProxyDo(opts: ProxyDoOptions = {}): {
    sandbox: ReviewSandbox;
    container: FakeContainer;
    map: Map<string, unknown>;
  } {
    containerRunning = opts.running ?? false;
    const container = makeContainer();
    if (opts.interceptError !== undefined) {
      const error = opts.interceptError;
      container.interceptOutboundHttps = mock(async () => {
        throw error;
      });
    }
    const map = opts.storage ?? new Map<string, unknown>();
    const ctx = {
      container,
      storage: {
        get: async (key: string) => map.get(key),
        put: async (key: string, value: unknown) => {
          map.set(key, value);
        },
        transaction: async <T>(
          closure: (txn: {
            get: <K>(key: string) => Promise<K | undefined>;
            put: (key: string, value: unknown) => Promise<void>;
          }) => Promise<T>,
        ): Promise<T> =>
          closure({
            get: async <K>(key: string) => map.get(key) as K | undefined,
            put: async (key: string, value: unknown) => {
              map.set(key, value);
            },
          }),
      },
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
      ...(opts.sandboxId === undefined ? {} : { id: { name: opts.sandboxId } }),
      ...(opts.exports === undefined ? {} : { exports: opts.exports }),
    };
    const sandbox = new SandboxV1(ctx as never, opts.env ?? {}) as unknown as ReviewSandbox;
    return { sandbox, container, map };
  }

  test("provision without llmProxy registers no outbound intercept and keeps start args", async () => {
    reset();
    const { sandbox, container, map } = makeProxyDo({
      sandboxId: "review-attempt-abc",
      exports: { LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }) },
    });

    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 })).toEqual({
      kind: "provisioned",
    });
    expect(map.get("container-egress-mode")).toBe("open");
    expect(interceptCalls).toEqual([]);
    expect(container.interceptOutboundHttps).toHaveBeenCalledTimes(0);
    expect(startCalls).toEqual([
      {
        image: "registry.example/review-sandbox@sha256:abc",
        instance: "basic",
        enableInternet: true,
      },
    ]);
  });

  test("provision with llmProxy registers the proxy host intercept before start", async () => {
    reset();
    const gatewayFetcher = { fetch: async () => new Response("ok") };
    const gatewayFactoryCalls: Array<{ props: { sandboxId: string } }> = [];
    const gateway = (o: { props: { sandboxId: string } }) => {
      gatewayFactoryCalls.push(o);
      return gatewayFetcher;
    };
    const passThroughFetchers: Record<string, { fetch: () => Promise<Response> }> = {
      "github.com": { fetch: async () => new Response("github") },
      "api.github.com": { fetch: async () => new Response("api") },
    };
    const passThroughFactoryCalls: Array<{ props: { host: string } }> = [];
    const passThrough = (o: { props: { host: string } }) => {
      passThroughFactoryCalls.push(o);
      return passThroughFetchers[o.props.host]!;
    };
    const { sandbox, map } = makeProxyDo({
      sandboxId: "review-attempt-abc",
      exports: { LlmProxyGateway: gateway, EgressPassThroughGateway: passThrough },
    });

    expect(
      await sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "provisioned" });
    expect(map.get("container-egress-mode")).toBe("locked");
    expect(gatewayFactoryCalls).toEqual([{ props: { sandboxId: "review-attempt-abc" } }]);
    expect(passThroughFactoryCalls).toEqual([
      { props: { host: "github.com" } },
      { props: { host: "api.github.com" } },
    ]);
    expect(interceptCalls).toEqual([
      { addr: LLM_PROXY_HOST, binding: gatewayFetcher },
      { addr: "github.com", binding: passThroughFetchers["github.com"] },
      { addr: "api.github.com", binding: passThroughFetchers["api.github.com"] },
    ]);
    expect(containerEvents).toEqual(["intercept", "intercept", "intercept", "start"]);
    expect(startCalls).toEqual([
      {
        image: "registry.example/review-sandbox@sha256:abc",
        instance: "basic",
        enableInternet: false,
      },
    ]);
  });

  test("provision with llmProxy and R2 env registers the read-only review-input intercept before start", async () => {
    reset();
    const accountId = "0123456789abcdef0123456789abcdef";
    const bucket = "mstar-inspector-review-input";
    const r2Host = `${accountId}.r2.cloudflarestorage.com`;
    const gatewayFetcher = { fetch: async () => new Response("ok") };
    const passThroughFetchers: Record<string, { fetch: () => Promise<Response> }> = {
      "github.com": { fetch: async () => new Response("github") },
      "api.github.com": { fetch: async () => new Response("api") },
      [r2Host]: { fetch: async () => new Response("r2") },
    };
    type PassThroughProps = {
      host: string;
      allowedMethods?: readonly string[];
      allowedPathPrefix?: string;
    };
    const passThroughFactoryCalls: Array<{ props: PassThroughProps }> = [];
    const passThrough = (o: { props: PassThroughProps }) => {
      passThroughFactoryCalls.push(o);
      return passThroughFetchers[o.props.host]!;
    };
    const { sandbox } = makeProxyDo({
      sandboxId: "review-attempt-abc",
      env: {
        REVIEW_INPUT_ACCOUNT_ID: accountId,
        REVIEW_INPUT_BUCKET_NAME: bucket,
      },
      exports: {
        LlmProxyGateway: () => gatewayFetcher,
        EgressPassThroughGateway: passThrough,
      },
    });

    expect(
      await sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "provisioned" });
    expect(passThroughFactoryCalls).toEqual([
      { props: { host: "github.com" } },
      { props: { host: "api.github.com" } },
      {
        props: {
          host: r2Host,
          allowedMethods: ["GET", "HEAD"],
          allowedPathPrefix: `/${bucket}/`,
        },
      },
    ]);
    expect(interceptCalls).toEqual([
      { addr: LLM_PROXY_HOST, binding: gatewayFetcher },
      { addr: "github.com", binding: passThroughFetchers["github.com"] },
      { addr: "api.github.com", binding: passThroughFetchers["api.github.com"] },
      { addr: r2Host, binding: passThroughFetchers[r2Host] },
    ]);
    expect(containerEvents).toEqual(["intercept", "intercept", "intercept", "intercept", "start"]);
    expect(startCalls).toEqual([
      {
        image: "registry.example/review-sandbox@sha256:abc",
        instance: "basic",
        enableInternet: false,
      },
    ]);
  });

  test("provision with llmProxy and empty account id keeps three intercepts", async () => {
    reset();
    const { sandbox } = makeProxyDo({
      sandboxId: "review-attempt-abc",
      env: { REVIEW_INPUT_ACCOUNT_ID: "", REVIEW_INPUT_BUCKET_NAME: "mstar-inspector-review-input" },
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
    });

    expect(
      await sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "provisioned" });
    expect(interceptCalls.map((call) => call.addr)).toEqual([LLM_PROXY_HOST, "github.com", "api.github.com"]);
    expect(containerEvents).toEqual(["intercept", "intercept", "intercept", "start"]);
    expect(startCalls[0]?.enableInternet).toBe(false);
  });

  test("provision with llmProxy and malformed R2 env fails closed before start", async () => {
    const malformedEnvs: Array<Record<string, unknown>> = [
      { REVIEW_INPUT_ACCOUNT_ID: "bad id", REVIEW_INPUT_BUCKET_NAME: "mstar-inspector-review-input" },
      { REVIEW_INPUT_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", REVIEW_INPUT_BUCKET_NAME: "bucket..name" },
      { REVIEW_INPUT_ACCOUNT_ID: "0123456789abcdef0123456789abcdef" },
    ];
    for (const env of malformedEnvs) {
      reset();
      const { sandbox, container } = makeProxyDo({
        sandboxId: "review-attempt-abc",
        env,
        exports: {
          LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
          EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
        },
      });

      expect(
        await sandbox.provision(MARKER, {
          deadlineEpochMs: Date.now() + 120_000,
          llmProxy: { host: LLM_PROXY_HOST },
        }),
      ).toEqual({ kind: "misconfigured", reason: "proxy_intercept_failed" });
      expect(interceptCalls).toEqual([]);
      expect(container.interceptOutboundHttps).toHaveBeenCalledTimes(0);
      expect(startCalls).toEqual([]);
      expect(containerEvents).toEqual([]);
    }
  });

  test("provision refuses a running slot started open when re-provisioned locked", async () => {
    reset();
    markerBytes = MARKER;
    const { sandbox, container } = makeProxyDo({
      running: true,
      sandboxId: "review-attempt-abc",
      storage: new Map<string, unknown>([["container-egress-mode", "open"]]),
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
    });

    expect(
      await sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "egress_mode_mismatch" });
    expect(interceptCalls).toEqual([]);
    expect(container.interceptOutboundHttps).toHaveBeenCalledTimes(0);
    expect(startCalls).toEqual([]);
  });

  test("provision refuses a running slot started locked when re-provisioned open", async () => {
    reset();
    markerBytes = MARKER;
    const { sandbox, container } = makeProxyDo({
      running: true,
      sandboxId: "review-attempt-abc",
      storage: new Map<string, unknown>([["container-egress-mode", "locked"]]),
    });

    expect(await sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 })).toEqual({
      kind: "misconfigured",
      reason: "egress_mode_mismatch",
    });
    expect(interceptCalls).toEqual([]);
    expect(container.interceptOutboundHttps).toHaveBeenCalledTimes(0);
    expect(startCalls).toEqual([]);
  });

  test("provision reuses a running slot when the requested egress mode matches", async () => {
    reset();
    markerBytes = MARKER;
    const locked = makeProxyDo({
      running: true,
      sandboxId: "review-attempt-abc",
      storage: new Map<string, unknown>([["container-egress-mode", "locked"]]),
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
    });
    expect(
      await locked.sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "provisioned" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);

    reset();
    markerBytes = MARKER;
    const open = makeProxyDo({
      running: true,
      storage: new Map<string, unknown>([["container-egress-mode", "open"]]),
    });
    expect(
      await open.sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 }),
    ).toEqual({ kind: "provisioned" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("provision without a stored egress mode refuses locked but keeps legacy open slots", async () => {
    reset();
    markerBytes = MARKER;
    const locked = makeProxyDo({
      running: true,
      sandboxId: "review-attempt-abc",
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
    });
    expect(
      await locked.sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "egress_mode_mismatch" });
    expect(startCalls).toEqual([]);

    reset();
    markerBytes = MARKER;
    const open = makeProxyDo({ running: true });
    expect(
      await open.sandbox.provision(MARKER, { deadlineEpochMs: Date.now() + 120_000 }),
    ).toEqual({ kind: "provisioned" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("provision with llmProxy fails closed as misconfigured when the gateway or sandbox id is missing", async () => {
    reset();
    const noGateway = makeProxyDo({ sandboxId: "review-attempt-abc", exports: {} });
    expect(
      await noGateway.sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "proxy_gateway_missing" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);

    reset();
    const noId = makeProxyDo({
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
    });
    expect(
      await noId.sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "proxy_gateway_missing" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);

    reset();
    const noExports = makeProxyDo({ sandboxId: "review-attempt-abc" });
    expect(
      await noExports.sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "proxy_gateway_missing" });
    expect(startCalls).toEqual([]);

    reset();
    const noPassThrough = makeProxyDo({
      sandboxId: "review-attempt-abc",
      exports: { LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }) },
    });
    expect(
      await noPassThrough.sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "proxy_gateway_missing" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("provision with llmProxy reports image_missing when no container image is bound", async () => {
    reset();
    const { sandbox, container } = makeProxyDo({
      sandboxId: "review-attempt-abc",
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
    });
    delete container.images.sandbox;

    expect(
      await sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "image_missing" });
    expect(interceptCalls).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("provision with llmProxy fails closed as misconfigured when intercept registration throws", async () => {
    reset();
    const { sandbox } = makeProxyDo({
      sandboxId: "review-attempt-abc",
      exports: {
        LlmProxyGateway: () => ({ fetch: async () => new Response("ok") }),
        EgressPassThroughGateway: () => ({ fetch: async () => new Response("ok") }),
      },
      interceptError: new Error("intercept rejected"),
    });

    expect(
      await sandbox.provision(MARKER, {
        deadlineEpochMs: Date.now() + 120_000,
        llmProxy: { host: LLM_PROXY_HOST },
      }),
    ).toEqual({ kind: "misconfigured", reason: "proxy_intercept_failed" });
    expect(containerEvents).toEqual([]);
    expect(startCalls).toEqual([]);
  });

  test("armLlmProxy stores the capability record and resets the call counter", async () => {
    reset();
    const { digest } = await mintCapabilityToken();
    const record: CapabilityRecord = {
      attemptId: "attempt-proxy",
      botId: "bot-proxy",
      tokenDigest: digest,
      providers: [],
      models: [],
      maxCalls: 3,
      expiresAt: Date.now() + 60_000,
    };
    const { sandbox, map } = makeProxyDo();

    await sandbox.armLlmProxy!(record);
    expect(map.get(LLM_PROXY_RECORD_KEY)).toEqual(record);
    expect(map.get(LLM_PROXY_CALLS_KEY)).toBe(0);
  });

  test("armLlmProxy rejects malformed records before writing storage", async () => {
    reset();
    const { digest } = await mintCapabilityToken();
    const valid: CapabilityRecord = {
      attemptId: "attempt-proxy",
      botId: "bot-proxy",
      tokenDigest: digest,
      providers: [],
      models: [],
      maxCalls: 3,
      expiresAt: Date.now() + 60_000,
    };
    const malformed: CapabilityRecord[] = [
      { ...valid, maxCalls: 0 },
      { ...valid, maxCalls: -1 },
      { ...valid, maxCalls: Number.NaN },
      { ...valid, maxCalls: Number.POSITIVE_INFINITY },
      { ...valid, expiresAt: 0 },
      { ...valid, expiresAt: -1 },
      { ...valid, expiresAt: Number.NaN },
      { ...valid, expiresAt: Number.POSITIVE_INFINITY },
      { ...valid, attemptId: "" },
      { ...valid, tokenDigest: "" },
    ];
    for (const record of malformed) {
      const { sandbox, map } = makeProxyDo();
      await expect(sandbox.armLlmProxy!(record)).rejects.toThrow();
      expect(map.has(LLM_PROXY_RECORD_KEY)).toBe(false);
      expect(map.has(LLM_PROXY_CALLS_KEY)).toBe(false);
    }
  });

  test("fetch delegates to handleLlmProxyRequest with DO storage, revoked flag, and D1/encryption env", async () => {
    reset();
    const { token, digest } = await mintCapabilityToken();
    const record: CapabilityRecord = {
      attemptId: "attempt-proxy",
      botId: "bot-proxy",
      tokenDigest: digest,
      providers: [
        {
          id: "opencode-zen",
          runtimeId: "opencode-zen",
          api: "anthropic-messages",
          baseUrl: "https://opencode.example/v1",
          models: ["model-a"],
          custom: false,
        },
      ],
      models: ["model-a"],
      maxCalls: 1,
      expiresAt: 1,
    };
    const storage = new Map<string, unknown>([
      [LLM_PROXY_RECORD_KEY, record],
      [LLM_PROXY_CALLS_KEY, 0],
    ]);
    const launchQueries: Array<{ sql: string; params: unknown[] }> = [];
    const fakeDb = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            launchQueries.push({ sql, params });
            return { first: async () => ({ state: "launched", revoked_ms: null }) };
          },
        };
      },
    };
    const cooldownShards: string[] = [];
    const keyCooldownNamespace = {
      getByName(name: string) {
        cooldownShards.push(name);
        return {
          getActiveMany: async () => ({}),
          recordFailure: async () => {
            throw new Error("not called");
          },
        };
      },
    };
    const { sandbox } = makeProxyDo({
      storage,
      env: {
        DB: fakeDb,
        DASHBOARD_ENCRYPTION_KEY: "fixture-encryption-key",
        KEY_COOLDOWN: keyCooldownNamespace,
      },
    });
    const request = new Request(`https://${LLM_PROXY_HOST}/opencode-zen/v1/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "model-a" }),
    });

    const response = await sandbox.fetch!(request);
    expect(response.status).toBe(403);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(await response.text())).toEqual({ error: "expired" });
    expect(cooldownShards).toEqual(["key-cooldown:bot-proxy"]);
    expect(launchQueries).toHaveLength(1);
    expect(launchQueries[0]!.sql).toContain("review_launches");
    expect(launchQueries[0]!.params).toEqual(["attempt-proxy"]);
  });

  test("fetch forwards DEPLOYMENT_MODE as deploymentMode and record.deploymentMode wins on conflict", async () => {
    reset();
    const botId = "bot-proxy-alias";
    const attemptId = "attempt-alias-sandbox";
    const configDigest = "a".repeat(64);
    const encryptionKey = Buffer.alloc(32, 43).toString("base64");

    async function seedProxyDb(): Promise<TestD1> {
      const db = createMigratedTestD1();
      db.raw
        .prepare(
          `INSERT INTO github_apps
             (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
              status, deleted_at, created_at, updated_at)
           VALUES (?, 5151, ?, 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
        )
        .run(botId, botId);
      syncSplitPair(db);
      const store = createAppConfigStore(db, encryptionKey);
      await store.addProviderKey(
        { botId, workspaceId: "default", role: "owner" },
        botId,
        "opencode",
        "fixture-alias-key",
      );
      db.raw
        .prepare(
          `INSERT INTO review_launches
             (attempt_id, state, claimed_at_ms, launched_at_ms, revoked_ms)
           VALUES (?, 'launched', 1000, 1000, NULL)`,
        )
        .run(attemptId);
      db.raw
        .prepare(
          `INSERT INTO review_attempt_handoffs
             (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms)
           VALUES (?, ?, ?, 'created', 1000, 1000)`,
        )
        .run(
          `delivery-${attemptId}`,
          attemptId,
          JSON.stringify({
            knownInputAdmission: { providerConfigDigest: "d".repeat(64) },
          }),
        );
      db.raw
        .prepare(
          `INSERT INTO billing_catalog_versions (
             id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
             shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
             byok_rate_bps, created_at
           ) VALUES ('cat-pro', 'pro', '2020-01-01T00:00:00.000Z', 0, 5, 0, 1, 100000000, 0, 20, 500, '2020-01-01T00:00:00.000Z')`,
        )
        .run();
      db.raw
        .prepare(
          `INSERT INTO workspace_subscriptions (
             workspace_id, plan_id, status, created_at, updated_at,
             catalog_version_id, current_period_start, current_period_end
           ) VALUES ('default', 'pro', 'active', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z',
                     'cat-pro', '2020-01-01T00:00:00.000Z', '2020-02-01T00:00:00.000Z')`,
        )
        .run();
      return db;
    }

    async function runProxy(
      envMode: string | undefined,
      recordMode: "saas" | "self-hosted" | undefined,
    ): Promise<Response> {
      const db = await seedProxyDb();
      const { token, digest } = await mintCapabilityToken();
      const aliasKeyId = await providerKeyId("fixture-alias-key");
      const record: CapabilityRecord = {
        attemptId,
        botId,
        tokenDigest: digest,
        providers: [],
        models: ["claude-fixture"],
        maxCalls: 5,
        expiresAt: Date.now() + 60_000,
        workspaceId: "default",
        reviewId: "review-alias-sandbox",
        level: "quick",
        ...(recordMode === undefined ? {} : { deploymentMode: recordMode }),
        configDigest,
        bots: [
          {
            botId,
            workspaceId: "default",
            scope: "own",
            source: "byok",
            multiplier: 1,
            configDigest,
            keyIds: { "opencode-zen": [aliasKeyId] },
          },
        ],
        aliases: [
          {
            alias: "alias-a",
            botId,
            providerId: "opencode-zen",
            runtimeId: "opencode-zen",
            custom: false,
            lanes: [{ api: "anthropic-messages", baseUrl: "https://opencode.example/v1" }],
            models: ["claude-fixture"],
            scope: "own",
            source: "byok",
            multiplier: 1,
            configDigest,
            workspaceId: "default",
          },
        ],
      };
      const storage = new Map<string, unknown>([
        [LLM_PROXY_RECORD_KEY, record],
        [LLM_PROXY_CALLS_KEY, 0],
      ]);
      const { sandbox } = makeProxyDo({
        storage,
        env: {
          DB: db,
          DASHBOARD_ENCRYPTION_KEY: encryptionKey,
          ...(envMode === undefined ? {} : { DEPLOYMENT_MODE: envMode }),
        },
      });
      const request = new Request(`https://${LLM_PROXY_HOST}/alias-a/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "claude-fixture" }),
      });
      return sandbox.fetch!(request);
    }

    const saasEnv = await runProxy("saas", undefined);
    expect(saasEnv.status).toBe(402);
    expect(saasEnv.headers.get("x-should-retry")).toBe("false");
    expect(await saasEnv.json()).toEqual({ error: "billing_refused" });

    const selfEnv = await runProxy("self-hosted", undefined);
    expect(selfEnv.status).toBe(503);
    expect(selfEnv.headers.get("x-should-retry")).toBe("false");
    expect(await selfEnv.json()).toEqual({ error: "billing_unavailable" });

    const recordSaas = await runProxy("self-hosted", "saas");
    expect(recordSaas.status).toBe(402);
    expect(await recordSaas.json()).toEqual({ error: "billing_refused" });

    const recordSelf = await runProxy("saas", "self-hosted");
    expect(recordSelf.status).toBe(503);
    expect(await recordSelf.json()).toEqual({ error: "billing_unavailable" });
  });
});
