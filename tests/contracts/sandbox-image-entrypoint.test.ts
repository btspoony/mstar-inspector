import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const ENTRYPOINT = join(REPO_ROOT, "sandbox-image", "entrypoint.sh");
const SCRIPT = readFileSync(ENTRYPOINT, "utf8");

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "mstar-entrypoint-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runEntrypoint(args: string[], env: Record<string, string>) {
  return Bun.spawnSync(["sh", ENTRYPOINT, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("sandbox-image/entrypoint.sh — non-root CA bundle", () => {
  test("merges system CA + Cloudflare CA into a 0644 bundle and exports the CA env", () => {
    withTempDir((dir) => {
      const systemCa = join(dir, "system-ca.crt");
      const cfCa = join(dir, "cloudflare-ca.crt");
      const bundle = join(dir, "bundle.crt");
      writeFileSync(systemCa, "-----BEGIN CERTIFICATE-----\nSYSTEM-CA-MARKER\n-----END CERTIFICATE-----\n");
      writeFileSync(cfCa, "-----BEGIN CERTIFICATE-----\nCF-CA-MARKER\n-----END CERTIFICATE-----\n");

      const result = runEntrypoint(
        ["sh", "-c", 'printf "%s\\n%s\\n%s\\n" "${GIT_SSL_CAINFO:-}" "${SSL_CERT_FILE:-}" "${NODE_EXTRA_CA_CERTS:-}"'],
        { CF_CA: cfCa, SYSTEM_CA: systemCa, OUT_BUNDLE: bundle },
      );

      expect(result.exitCode).toBe(0);
      const contents = readFileSync(bundle, "utf8");
      expect(contents).toContain("SYSTEM-CA-MARKER");
      expect(contents).toContain("CF-CA-MARKER");
      expect(statSync(bundle).mode & 0o777).toBe(0o644);
      expect(result.stdout.toString().trim().split("\n")).toEqual([bundle, bundle, bundle]);
    });
  });

  test("missing Cloudflare CA leaves defaults untouched (no bundle, no CA env)", () => {
    withTempDir((dir) => {
      const systemCa = join(dir, "system-ca.crt");
      const bundle = join(dir, "bundle.crt");
      writeFileSync(systemCa, "SYSTEM-CA-MARKER\n");

      const result = runEntrypoint(
        [
          "sh",
          "-c",
          'printf "%s|%s|%s\\n" "${GIT_SSL_CAINFO:-unset}" "${SSL_CERT_FILE:-unset}" "${NODE_EXTRA_CA_CERTS:-unset}"',
        ],
        { CF_CA: join(dir, "absent.crt"), SYSTEM_CA: systemCa, OUT_BUNDLE: bundle },
      );

      expect(result.exitCode).toBe(0);
      expect(existsSync(bundle)).toBe(false);
      expect(result.stdout.toString().trim()).toBe("unset|unset|unset");
    });
  });

  test("never rewrites the system trust store", () => {
    expect(SCRIPT).not.toContain("update-ca-certificates");
  });

  test("execs the given command with its arguments", () => {
    withTempDir((dir) => {
      const result = runEntrypoint(["sh", "-c", 'printf "%s,%s" "$1" "$2"', "_", "alpha", "beta"], {
        CF_CA: join(dir, "absent.crt"),
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe("alpha,beta");
    });
  });

  test("with no arguments execs `sleep infinity` (stubbed, never a real sleep)", () => {
    withTempDir((dir) => {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const stub = join(bin, "sleep");
      writeFileSync(stub, '#!/bin/sh\nprintf "stub-sleep %s\\n" "$*"\n');
      chmodSync(stub, 0o755);

      const result = runEntrypoint([], {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        CF_CA: join(dir, "absent.crt"),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe("stub-sleep infinity");
    });
  });
});
