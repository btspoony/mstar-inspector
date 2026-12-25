
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { OMP_SANDBOX_IMAGE_PINS, enabledSandboxImages, getSandboxImage } from "../../src/contracts/sandbox-images";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const OMP_IMAGE = getSandboxImage("omp")!;

describe("registry build-definition parity (qc1 F-001)", () => {
  test("the omp Dockerfile path exists and both wrangler configs reference exactly it", () => {
    expect(existsSync(join(REPO_ROOT, OMP_IMAGE.dockerfilePath))).toBe(true);
    expect(OMP_IMAGE.wranglerImagePath).toBe(`./${OMP_IMAGE.dockerfilePath}`);
    const enabledPaths = new Set(enabledSandboxImages().map((entry) => entry.wranglerImagePath));
    for (const config of ["wrangler.jsonc", "wrangler.smoke.jsonc"]) {
      const text = readFileSync(join(REPO_ROOT, config), "utf8");
      const dockerfiles = new Set([...text.matchAll(/"dockerfile":\s*"([^"]+)"/g)].map((match) => match[1]));
      expect(dockerfiles).toEqual(enabledPaths);
      const buildContexts = new Set(
        [...text.matchAll(/"build_context":\s*"([^"]+)"/g)].map((match) => match[1]),
      );
      expect(buildContexts).toEqual(new Set(["."]));
    }
  });
});

describe("Dockerfile harness clone ref mirrors the registry pin", () => {
  const dockerfile = readFileSync(join(REPO_ROOT, OMP_IMAGE.dockerfilePath), "utf8");
  const ANCHOR = /#\s*mstar-harness plugin, pinned ref ([0-9a-f]{40}) \(tag v([^,]+), bumped (\d{4}-\d{2}-\d{2})\)/;
  const FETCH = /git -C \/opt\/mstar-harness fetch --depth 1 origin ([0-9a-f]{40})/;

  test("the anchor comment names the pinned ref", () => {
    const match = ANCHOR.exec(dockerfile);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(OMP_SANDBOX_IMAGE_PINS.harnessRef);
  });

  test("the shallow fetch requests the same commit", () => {
    const match = FETCH.exec(dockerfile);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(OMP_SANDBOX_IMAGE_PINS.harnessRef);
  });

  test("the anchor's TAG and the registry's harnessVersion name one release", () => {
    const match = ANCHOR.exec(dockerfile);
    expect(match, "the anchor comment must carry its tag").not.toBeNull();
    expect(match![2]).toBe(OMP_SANDBOX_IMAGE_PINS.harnessVersion);
    expect(OMP_SANDBOX_IMAGE_PINS.harnessCliVersion).toBe(OMP_SANDBOX_IMAGE_PINS.harnessVersion);
    expect(match![3]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("Dockerfile non-root runtime shape", () => {
  const dockerfile = readFileSync(join(REPO_ROOT, OMP_IMAGE.dockerfilePath), "utf8");
  const lines = dockerfile.split("\n").map((line) => line.trim());

  test("declares the mstar user and group with uid/gid 10001", () => {
    expect(dockerfile).toMatch(/groupadd -g 10001 mstar/);
    expect(dockerfile).toMatch(/useradd -m -u 10001 -g mstar -s \/bin\/bash mstar/);
  });

  test("runs as USER mstar after the build-time non-root assertion", () => {
    const userIndex = lines.indexOf("USER mstar");
    expect(userIndex).toBeGreaterThan(-1);
    const verifyIndex = lines.indexOf("RUN /usr/local/bin/verify-nonroot.sh");
    expect(verifyIndex).toBeGreaterThan(userIndex);
    const entrypointIndex = lines.indexOf('ENTRYPOINT ["/usr/local/bin/mstar-entrypoint"]');
    expect(entrypointIndex).toBeGreaterThan(verifyIndex);
    expect(lines).toContain('CMD ["sleep", "infinity"]');
  });

  test("moves the global bun CLI to /opt/bun-global and puts it on PATH", () => {
    expect(dockerfile).toContain("ENV BUN_INSTALL=/opt/bun-global");
    expect(dockerfile).toContain('ENV PATH="/opt/bun-global/bin:${PATH}"');
    expect(dockerfile).toContain("/opt/bun-global/install/global");
    expect(dockerfile).toContain("/opt/bun-global/bin/mstar");
    expect(dockerfile).not.toContain("/root/.bun/bin");
  });

  test("prepares writable paths for mstar and keeps runtime paths readable", () => {
    expect(dockerfile).toMatch(/chown -R mstar:mstar [^\n]*\/workspace[^\n]*\/opt\/omp-agent[^\n]*\/home\/mstar/);
    expect(dockerfile).toMatch(/chmod -R a\+rX [^\n]*\/opt\/runner[^\n]*\/opt\/mstar-harness[^\n]*\/opt\/bun-global/);
  });

  test("COPYs the entrypoint and verify-nonroot scripts as files and marks them executable", () => {
    expect(dockerfile).toContain("COPY sandbox-image/entrypoint.sh /usr/local/bin/mstar-entrypoint");
    expect(dockerfile).toContain("COPY sandbox-image/verify-nonroot.sh /usr/local/bin/verify-nonroot.sh");
    expect(dockerfile).toContain("RUN chmod +x /usr/local/bin/mstar-entrypoint");
    expect(dockerfile).toContain("RUN chmod +x /usr/local/bin/verify-nonroot.sh");
    expect(dockerfile).not.toMatch(/COPY\s+--(chown|chmod)/);
  });

  test("verify-cli scripts default to the /opt/bun-global install root", () => {
    const lock = readFileSync(join(REPO_ROOT, "sandbox-image", "verify-cli-lock.sh"), "utf8");
    const shim = readFileSync(join(REPO_ROOT, "sandbox-image", "verify-cli-shim.sh"), "utf8");
    expect(lock).toContain("/opt/bun-global/install/global");
    expect(lock).not.toContain("/root/.bun");
    expect(shim).toContain("/opt/bun-global/install/global");
    expect(shim).toContain("/opt/bun-global/bin/mstar");
    expect(shim).not.toContain("/root/.bun");
  });
});


