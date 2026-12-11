import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
  return /^- name: (?:"([^"]*)"|([^#]*?))$/.exec(step.split("\n")[0] ?? "")?.[1] ?? step.split("\n")[0] ?? "";
}

function bucketSteps(steps: Step[]): Step[] {
  return steps.filter((step) => step.text.includes("wrangler r2 bucket create"));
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
    }
  });

  test("the create step is re-runnable: an existing same-account bucket is accepted", () => {
    for (const path of [STAGING, PRODUCTION]) {
      const [step] = bucketSteps(deployJobSteps(path));
      expect(step, `${path}: no r2 bucket create step`).toBeDefined();
      // `r2 bucket create` is not documented as idempotent on the pinned CLI, so
      // the step accepts exactly the already-exists answer and fails otherwise.
      expect(step!.text).toContain("already exists");
      expect(step!.text).toContain("code: 10004");
      expect(step!.text).toContain("exit 1");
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
