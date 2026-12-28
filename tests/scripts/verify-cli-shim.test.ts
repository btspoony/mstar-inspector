import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../..");
const SCRIPT = join(REPO_ROOT, "sandbox-image", "verify-cli-shim.sh");
const PRERELEASE = "7.0.0-rc.1";

function fixture(): { root: string; script: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), "verify-cli-shim-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "mstar");
  writeFileSync(
    shim,
    `#!/usr/bin/env bun\nif (!process.argv.includes("--version")) process.exit(2);\nconsole.log(${JSON.stringify(PRERELEASE)});\n`,
  );
  chmodSync(shim, 0o755);
  const sandbox = join(root, "sandbox-image");
  mkdirSync(join(sandbox, "cli-global"), { recursive: true });
  copyFileSync(SCRIPT, join(sandbox, "verify-cli-shim.sh"));
  writeFileSync(
    join(sandbox, "cli-global", "package.json"),
    `${JSON.stringify({ "@mstar-harness/cli": PRERELEASE }, null, 2)}\n`,
  );
  return {
    root,
    script: join(sandbox, "verify-cli-shim.sh"),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
  };
}

function run(script: string, args: string[], env: NodeJS.ProcessEnv): { code: number; out: string } {
  const proc = Bun.spawnSync(["sh", script, ...args], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode ?? -1, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
}

describe("verify-cli-shim.sh prerelease version handling", () => {
  test("reads a prerelease pin from the manifest beside the script", () => {
    const f = fixture();
    try {
      const result = run(f.script, [], f.env);
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain(`CLI_SHIM_VERSION=pass (${PRERELEASE})`);
      expect(result.out).toContain("CLI_SHIM_VERIFY=pass");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("accepts an explicit prerelease version argument", () => {
    const f = fixture();
    try {
      const result = run(SCRIPT, [PRERELEASE], f.env);
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain(`CLI_SHIM_VERSION=pass (${PRERELEASE})`);
      expect(result.out).toContain("CLI_SHIM_VERIFY=pass");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("rejects a mismatched version", () => {
    const f = fixture();
    try {
      const result = run(SCRIPT, ["7.0.0-rc.2"], f.env);
      expect(result.code, result.out).toBe(1);
      expect(result.out).toContain("FAIL cli-version");
      expect(result.out).toContain(`reported '${PRERELEASE}'`);
      expect(result.out).toContain("expected '7.0.0-rc.2'");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
