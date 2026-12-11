/**
 * A fake `sandbox-shim` write exchange, for suites that exercise the REAL
 * `SandboxV1` with a fake container. `Files.writeFile` opens one shim exec and
 * streams the document into its stdin; the shim answers with an opening and a
 * terminal success frame on stdout (`sandbox-shim` protocol v1).
 */
import type { ExecOutput } from "@cloudflare/workers-types";

/** The shim's argv[0] inside the review image (pinned by the Dockerfile). */
export const SHIM_PATH = "/usr/local/bin/sandbox-shim";

/** One 10-byte protocol-v1 success frame: magic, version 1, kind 0, zero payload. */
const SUCCESS_FRAME = new Uint8Array([0x53, 0x42, 0x58, 0x46, 1, 0, 0, 0, 0, 0]);

/** True when `cmd` is the shim's `write` operation on `path`. */
export function isShimWrite(cmd: readonly string[]): boolean {
  return cmd[0] === SHIM_PATH && cmd[1] === "write";
}

/** True when `cmd` is the shim's `rename` operation. */
export function isShimRename(cmd: readonly string[]): boolean {
  return cmd[0] === SHIM_PATH && cmd[1] === "rename";
}

/** The one path a shim write targets (`cmd[2]`). */
export function shimWritePath(cmd: readonly string[]): string {
  return cmd[2] ?? "";
}

/**
 * The fake process for one shim write: stdin collects the document, stdout
 * carries the opening + terminal success frames, exit code 0. `gate` models a
 * stalled transport: the chunk is delivered (and recorded by the caller) only
 * when the gate resolves — possibly AFTER the SDK aborted the call.
 */
export function fakeShimWriteProcess(
  onBytes: (chunk: Uint8Array) => void,
  opts?: { gate?: Promise<void> },
) {
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(SUCCESS_FRAME);
      controller.enqueue(SUCCESS_FRAME);
      controller.close();
    },
  });
  const stdin = new WritableStream<Uint8Array>({
    write(chunk) {
      if (opts?.gate === undefined) {
        onBytes(chunk);
        return;
      }
      return opts.gate.then(() => onBytes(chunk));
    },
  });
  return {
    stdout,
    stderr: null,
    stdin,
    exitCode: Promise.resolve(0),
    output: async () =>
      ({ stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0), exitCode: 0 }) as unknown as ExecOutput,
    kill() {},
  };
}
