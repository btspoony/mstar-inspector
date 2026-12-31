import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stripJsonComments } from "../../scripts/check-image-inputs";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const STAGING = join(REPO_ROOT, ".github/workflows/deploy.yml");
const PRODUCTION = join(REPO_ROOT, ".github/workflows/deploy-prod.yml");
const CONFIG = join(REPO_ROOT, "wrangler.jsonc");

/** One workflow step's raw text, from a deploy job's `- name:` to the next one. */
type Step = { name: string; text: string };

function deployJobSteps(path: string): Step[] {
  const lines = readFileSync(path, "utf8").split("\n");
  const jobStart = lines.findIndex((line) => /^ {2}deploy:$/.test(line));
  if (jobStart === -1) throw new Error(`${path}: no deploy job`);
  const jobEnd = lines.findIndex((line, index) => index > jobStart && /^ {2}[a-z]/.test(line));
  const body = lines.slice(jobStart, jobEnd === -1 ? lines.length : jobEnd);
  const steps: Step[] = [];
  let current: string[] | null = null;
  for (const line of body) {
    if (/^ {6}- /.test(line)) {
      if (current !== null) steps.push({ name: nameOf(current.join("\n")), text: current.join("\n") });
      current = [line];
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) steps.push({ name: nameOf(current.join("\n")), text: current.join("\n") });
  return steps;
}

function nameOf(step: string): string {
  const line = (step.split("\n")[0] ?? "").trim();
  const match = /^- name: (?:"([^"]*)"|([^#]*?))$/.exec(line);
  return match?.[1] ?? match?.[2] ?? line;
}

function bucketSteps(steps: Step[]): Step[] {
  return steps.filter((step) => commandText(step.text).includes("wrangler r2 bucket create"));
}

/** A step's executable lines: a comment that NAMES a command runs nothing. */
function commandText(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

/** Every step that publishes a Worker version. */
function publishingSteps(steps: Step[]): Step[] {
  return steps.filter((step) => /wrangler (secret bulk|deploy)\b/.test(commandText(step.text)));
}

/** The step's `run:` script, dedented: the exact text GitHub executes. */
function runScript(step: Step): string {
  const lines = step.text.split("\n");
  const start = lines.findIndex((line) => /^\s*run:\s*\|$/.test(line));
  if (start === -1) throw new Error(`${step.name}: no run block`);
  const header = /^\s*/.exec(lines[start]!)?.[0].length ?? 0;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && (/^\s*/.exec(line)?.[0].length ?? 0) <= header) break;
    body.push(line);
  }
  const indent = Math.min(
    ...body.filter((line) => line.trim() !== "").map((line) => /^\s*/.exec(line)![0].length),
  );
  return body.map((line) => line.slice(Math.min(indent, line.length))).join("\n");
}

/**
 * The `bunx` the step resolves instead of the real one: no Cloudflare call ever
 * leaves this machine. `created` and `duplicate` are the two answers the step
 * must accept; `unrelated` is any other failure it must abort on.
 */
const FAKE_BUNX = `#!/usr/bin/env bash
case "\${FAKE_R2_RESULT:-created}" in
  created) echo "create $*"; exit 0 ;;
  duplicate) echo "A bucket with that name already exists." >&2; echo "code: 10004" >&2; exit 1 ;;
  unrelated) echo "Authentication error [code: 10000]" >&2; exit 1 ;;
esac
`;

/** Run the step's own script with the fake CLI first on PATH. */
function runStep(step: Step, result: "created" | "duplicate" | "unrelated") {
  const bin = mkdtempSync(join(tmpdir(), "deploy-r2-"));
  try {
    const fake = join(bin, "bunx");
    writeFileSync(fake, FAKE_BUNX);
    chmodSync(fake, 0o755);
    return spawnSync("bash", ["-c", runScript(step)], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_R2_RESULT: result },
    });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

  test("both workflows render ./wrangler.deploy.jsonc before config-bound wrangler calls", () => {
    for (const [label, path] of [
      ["staging", STAGING],
      ["production", PRODUCTION],
    ] as const) {
      const steps = deployJobSteps(path);
      const render = steps.find((step) => step.name === "Render wrangler config");
      expect(render, `${label}: no Render wrangler config step`).toBeDefined();
      expect(render!.text, `${label}: render step must write ./wrangler.deploy.jsonc`).toContain(
        "--out ./wrangler.deploy.jsonc",
      );
      expect(render!.text, `${label}: render step must not use $RUNNER_TEMP`).not.toContain("$RUNNER_TEMP");
      const firstConfigWrangler = steps.findIndex((step) =>
        /bunx wrangler (d1 migrations apply|d1 execute|deploy|secret bulk|deployments list|r2 bucket create)\b/.test(
          commandText(step.text),
        ),
      );
      expect(firstConfigWrangler, `${label}: no config-bound wrangler invocation found`).toBeGreaterThan(-1);
      expect(steps.indexOf(render!), `${label}: render must precede config-bound wrangler calls`).toBeLessThan(
        firstConfigWrangler,
      );
      if (label === "production") {
        const names = steps.map((step) => step.name);
        expect(steps.indexOf(render!)).toBeGreaterThan(names.indexOf("Assert tag identity"));
        expect(steps.indexOf(render!)).toBeGreaterThan(
          names.indexOf("Validate the tag against the checked-out version surfaces"),
        );
      }
    }
  });

describe("deploy prerequisites — the private review-input bucket", () => {
  const config = JSON.parse(stripJsonComments(readFileSync(CONFIG, "utf8"))) as {
    r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
    env?: { production?: { r2_buckets?: Array<{ binding?: string; bucket_name?: string }> } };
  };

  test("each workflow creates the bucket its Worker binds, before any publishing step", () => {
    for (const [label, path, expected] of [
      ["staging", STAGING, config.r2_buckets?.[0]?.bucket_name],
      ["production", PRODUCTION, config.env?.production?.r2_buckets?.[0]?.bucket_name],
    ] as const) {
      expect(expected, `${label}: wrangler.jsonc declares no review-input bucket`).toBeString();
      const steps = deployJobSteps(path);
      const buckets = bucketSteps(steps);
      expect(buckets, `${label}: no r2 bucket create step`).toHaveLength(1);
      expect(buckets[0]!.text, `${label}: wrong bucket`).toContain(`bucket=${expected}`);
      const firstPublish = steps.findIndex((step) => publishingSteps([step]).length > 0);
      const create = steps.indexOf(buckets[0]!);
      expect(create, `${label}: the bucket must exist before the first publishing step`).toBeLessThan(firstPublish);
    }
  });

  test("the create step carries its own credentials: wrangler authenticates per command", () => {
    for (const path of [STAGING, PRODUCTION]) {
      const [step] = bucketSteps(deployJobSteps(path));
      expect(step, `${path}: no r2 bucket create step`).toBeDefined();
      // The account check's token is step-scoped; a clean runner cannot create
      // (or even check) a bucket without this step's own token.
      expect(step!.text).toContain("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}");
      expect(step!.text).toContain("--config ./wrangler.deploy.jsonc");
    }
  });

  test("the create step is re-runnable: an existing same-account bucket is accepted, any other failure aborts", () => {
    for (const [label, path, expected] of [
      ["staging", STAGING, config.r2_buckets?.[0]?.bucket_name],
      ["production", PRODUCTION, config.env?.production?.r2_buckets?.[0]?.bucket_name],
    ] as const) {
      expect(expected, `${label}: wrangler.jsonc declares no review-input bucket`).toBeString();
      const [step] = bucketSteps(deployJobSteps(path));
      expect(step, `${label}: no r2 bucket create step`).toBeDefined();
      // `r2 bucket create` is not documented as idempotent on the pinned CLI, so the step must
      // ACCEPT the already-exists answer and reject everything else. Stating that in the shell is
      // not enough: run the step's own script against a fake CLI and judge its exit status.
      const created = runStep(step!, "created");
      expect(created.status, `${label}: a first create must pass\n${created.stderr}`).toBe(0);
      expect(created.stdout, `${label}: the step must create the bucket its Worker binds`).toContain(expected!);
      const duplicate = runStep(step!, "duplicate");
      expect(duplicate.status, `${label}: an already-exists answer must pass\n${duplicate.stderr}`).toBe(0);
      const unrelated = runStep(step!, "unrelated");
      expect(unrelated.status, `${label}: an unrelated failure must abort the deploy\n${unrelated.stderr}`).toBe(1);
    }
  });

  test("provisioning never makes the bucket public", () => {
    for (const path of [STAGING, PRODUCTION]) {
      const commands = commandText(readFileSync(path, "utf8"));
      for (const publicSurface of ["r2.dev", "r2 bucket domain", "--public", "public_url"]) {
        expect(commands.includes(publicSurface), `${path}: ${publicSurface} would expose the private input`).toBe(false);
      }
    }
  });
});
