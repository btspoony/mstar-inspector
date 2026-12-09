import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * The module-graph regression: `./sandbox` links the workerd-only
 * `cloudflare:workers` builtin at module-link time, so an attempt module that
 * imports even a pure helper from it cannot load outside the Worker runtime.
 * CI runs `bun test --isolate` with no Workers preload, which is exactly this
 * condition; each probe below therefore runs in a FRESH Bun process (a
 * subprocess never inherits `tests/helpers/cloudflare-workers-mock.ts`).
 */
const repoRoot = join(import.meta.dir, "../..");

function freshImport(specifier: string) {
  return Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(specifier)})`], {
    cwd: repoRoot,
    env: { ...process.env, BUN_ENV: "test" },
  });
}

describe("the observation leaf is dependency-free", () => {
  test("a fresh Bun process imports the leaf with no Workers preload", () => {
    const result = freshImport("./src/pipeline/sandbox-observation.ts");
    expect(result.stderr.toString()).not.toContain("cloudflare:workers");
    expect(result.exitCode).toBe(0);
  });

  test("the attempt modules that carry teardown evidence no longer link the Durable Object", () => {
    for (const specifier of ["./src/pipeline/review-attempt.ts", "./src/pipeline/review-attempt-execution.ts"]) {
      const result = freshImport(specifier);
      expect(result.stderr.toString()).not.toContain("cloudflare:workers");
      expect(result.exitCode).toBe(0);
    }
  });
});
