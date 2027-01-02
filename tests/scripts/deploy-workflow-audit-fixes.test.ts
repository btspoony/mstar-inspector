import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PY_DUMP = "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))";
const MIGRATIONS_STEP = "Apply D1 migrations (remote)";
const REQUIRED_SECRETS = [
  "OAUTH_CLIENT_SECRET",
  "DASHBOARD_SESSION_SECRET",
  "DASHBOARD_ENCRYPTION_KEY",
  "R2_PRESIGN_ACCESS_KEY_ID",
  "R2_PRESIGN_SECRET_ACCESS_KEY",
] as const;

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
};

function parseWorkflow(rel: string): Record<string, any> {
  const path = join(REPO_ROOT, ".github", "workflows", rel);
  const proc = Bun.spawnSync(["python3", "-c", PY_DUMP, path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `python3 yaml parse failed for ${rel} (${proc.exitCode}): ${proc.stderr.toString().trim()}`,
    );
  }
  return JSON.parse(proc.stdout.toString());
}

const deploySteps = (parseWorkflow("deploy.yml").jobs.deploy.steps as Step[]);
const digestStep = deploySteps.find((step) => (step.name ?? "").includes("image digest"));
if (digestStep === undefined || typeof digestStep.run !== "string") {
  throw new Error("deploy.yml has no image digest step");
}
const digestRun: string = digestStep.run;

function runDigestStep(log: string): { code: number; out: string; digest: string } {
  const dir = mkdtempSync(join(tmpdir(), "digest-step-"));
  try {
    writeFileSync(join(dir, "deploy.log"), log);
    const proc = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", digestRun], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const digestPath = join(dir, "image_digest.txt");
    return {
      code: proc.exitCode ?? -1,
      out: proc.stdout.toString() + proc.stderr.toString(),
      digest: existsSync(digestPath) ? readFileSync(digestPath, "utf8").trim() : "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("deploy.yml image digest guard", () => {
  test("a no-push deploy log records unchanged and exits 0", () => {
    const result = runDigestStep("Uploaded mstar-inspector\nNo changes to be made\n");
    expect(result.code).toBe(0);
    expect(result.digest).toBe("unchanged (no push in this deploy)");
  });

  test("a push log without a digest still fails", () => {
    const result = runDigestStep("Uploaded mstar-inspector\nDeployed worker\n");
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("::error::");
  });
});

describe("deploy.yml required-secret preflight ordering", () => {
  test("a non-mutating required-secret preflight runs before remote D1 migrations", () => {
    const migrationsIndex = deploySteps.findIndex((step) => step.name === MIGRATIONS_STEP);
    expect(migrationsIndex, "deploy.yml has no Apply D1 migrations (remote) step").toBeGreaterThan(-1);

    const isNonMutatingPreflight = (step: Step): boolean => {
      const run = step.run ?? "";
      return run.includes(":?required") && !/\bwrangler\b/.test(run);
    };
    const preflightIndex = deploySteps.findIndex(isNonMutatingPreflight);
    expect(
      preflightIndex,
      "deploy.yml has no non-mutating :?required secret preflight step",
    ).toBeGreaterThan(-1);
    expect(preflightIndex).toBeLessThan(migrationsIndex);

    const preflight = deploySteps[preflightIndex]!;
    for (const secret of REQUIRED_SECRETS) {
      expect(preflight.run, `preflight must assert ${secret}`).toContain(secret);
      expect(preflight.env?.[secret], `preflight must bind ${secret}`).toBe(
        "${{ secrets." + secret + " }}",
      );
    }

    const writeIndex = deploySteps.findIndex((step) => step.name === "Write required secrets");
    expect(writeIndex, "Write required secrets step is missing").toBeGreaterThan(migrationsIndex);
  });
});
