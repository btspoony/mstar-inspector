import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verdict } from "../../scripts/provider-catalog/pr-verdict";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PY_DUMP = "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))";

function parseWorkflow(rel: string): Record<string, any> {
  const path = join(REPO_ROOT, ".github", "workflows", rel);
  const proc = Bun.spawnSync(["python3", "-c", PY_DUMP, path], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`${rel} is not valid YAML: ${proc.stderr.toString()}`);
  return JSON.parse(proc.stdout.toString()) as Record<string, any>;
}

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
};

const wf = parseWorkflow("refresh-catalog.yml");
const steps = wf.jobs.refresh.steps as Step[];
const byId = new Map(steps.filter((step) => step.id !== undefined).map((step) => [step.id!, step]));
const runs = steps.map((step) => step.run ?? "").join("\n---step---\n");

describe("refresh-catalog.yml trigger and permissions", () => {
  test("runs daily off-peak plus a manual dispatch", () => {
    const on = wf["true"] as { schedule: { cron: string }[]; workflow_dispatch: unknown };
    expect(on.schedule).toHaveLength(1);
    expect(on.schedule[0]!.cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(Number(on.schedule[0]!.cron.split(" ")[0])).toBeGreaterThan(0);
    expect(Object.hasOwn(on, "workflow_dispatch")).toBe(true);
  });

  test("writes contents (the branch), pull requests (the PR) and commit statuses (the gate check) — nothing else", () => {
    expect(wf.permissions).toEqual({ contents: "write", "pull-requests": "write", statuses: "write" });
  });
});

describe("refresh-catalog.yml step chain", () => {
  test("the required steps appear in dependency order", () => {
    const order = [
      "Fetch the models.dev snapshot",
      "Regenerate the catalog",
      "Repair the image-input fingerprint",
      "Decide whether anything changed",
      "Typecheck",
      "Test",
      "Decide whether this run may publish",
      "Commit and force-update the refresh branch",
      "Publish the gate status",
      "Open or update the refresh PR",
    ];
    const positions = order.map((name) => steps.findIndex((step) => step.name === name));
    expect(positions).not.toContain(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test("the fetch and regenerate commands are the scripts' own entry points", () => {
    expect(byId.get("diff")).toBeDefined();
    expect(runs).toContain("bun run scripts/provider-catalog/fetch-models-dev.ts");
    expect(runs).toContain("bun run provider:catalog");
    expect(runs).toContain("bun scripts/check-image-inputs.ts --base origin/main --write");
    expect(runs).toContain("bun run typecheck");
    expect(runs).toContain("bun test --isolate");
    expect(runs).not.toMatch(/\bbun test tests\b/);
    const testStep = byId.get("test");
    expect(testStep?.run).toContain("bun test --isolate");
    expect(testStep?.run).not.toMatch(/\bbun test tests\b/);
  });

  test("an unchanged tree stops before verification and before any PR step", () => {
    const gate = steps.findIndex((step) => step.name === "Decide whether anything changed");
    for (const name of [
      "Typecheck",
      "Test",
      "Commit and force-update the refresh branch",
      "Publish the gate status",
      "Open or update the refresh PR",
    ]) {
      const step = steps.find((candidate) => candidate.name === name)!;
      expect(step.if, name).toBe("steps.diff.outputs.changed == 'true'");
      expect(steps.indexOf(step)).toBeGreaterThan(gate);
    }
    expect(byId.get("diff")!.run).toContain("git diff --cached --quiet");
  });
});

describe("refresh-catalog.yml guards", () => {
  test("never pushes to main — the only push target is the branch variable, guarded", () => {
    expect(wf.jobs.refresh.env.BRANCH).toBe("chore/catalog-refresh");
    expect(runs).not.toMatch(/git push[^\n]*\bmain\b/);
    expect(runs).not.toMatch(/git push[^\n]*\bHEAD:main\b/);
    expect(runs).toContain('git push --force origin "$BRANCH"');
    expect(runs).toContain('[ "$BRANCH" = "main" ]');
  });

  test("never creates a duplicate PR: an open PR for the branch is updated in place", () => {
    const prStep = steps.find((step) => step.name === "Open or update the refresh PR")!;
    const script = prStep.run!;
    expect(script).toContain("gh pr list --head \"$BRANCH\" --state open --json number");
    expect(script).toContain("gh pr edit");
    expect(script).toMatch(/if \[ -n "\$OPEN" \]; then/);
    expect(script).toMatch(/else\s+gh pr create/);
    expect(script.indexOf("gh pr create")).toBeGreaterThan(script.indexOf("else"));
    expect(script.slice(script.indexOf("gh pr create"))).toContain('--head "$BRANCH"');
    expect(script.slice(script.indexOf("gh pr create"))).toContain("--base main");
  });

  test("the create/update choice is exercised, not just read", () => {
    const prStep = steps.find((step) => step.name === "Open or update the refresh PR")!;
    for (const [open, expected] of [
      ["", "create"],
      ["7", "edit"],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), "pr-step-"));
      try {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        const record = join(dir, "argv.log");
        writeFileSync(
          join(bin, "gh"),
          `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(record)}\n` +
            `case "$1 $2" in\n  "pr list") echo ${JSON.stringify(open)} ;;\nesac\n`,
        );
        chmodSync(join(bin, "gh"), 0o755);
        const script = `BRANCH=chore/catalog-refresh\nRUNNER_TEMP=${JSON.stringify(dir)}\n` +
          `printf 'body\\n' > "$RUNNER_TEMP/pr-body.md"\n${prStep.run}`;
        const proc = Bun.spawnSync(["bash", "-e", "-c", script], {
          cwd: dir,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "x" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proc.exitCode, proc.stderr.toString()).toBe(0);
        const calls = readFileSync(record, "utf8");
        expect(calls).toContain("pr list");
        if (expected === "create") {
          expect(calls).toContain("pr create");
          expect(calls).not.toContain("pr edit");
        } else {
          expect(calls).toContain("pr edit 7");
          expect(calls).not.toContain("pr create");
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("nothing is published unless the tree is green", () => {
    for (const id of ["typecheck", "test"]) {
      expect(byId.get(id)!.run, id).toBeDefined();
      expect(byId.get(id)!["continue-on-error"], id).toBeUndefined();
      expect(byId.get(id)!.if, id).toBe("steps.diff.outputs.changed == 'true'");
    }
    const gate = byId.get("gate")!;
    expect(gate).toBeDefined();
    expect(gate.run).toContain("scripts/provider-catalog/pr-verdict.ts");
    expect(gate.run).toContain("$TYPECHECK_OUTCOME");
    expect(gate.run).toContain("$TEST_OUTCOME");
    const gateAt = steps.indexOf(gate);
    for (const name of [
      "Build the PR body",
      "Commit and force-update the refresh branch",
      "Publish the gate status",
      "Open or update the refresh PR",
    ]) {
      expect(steps.indexOf(steps.find((step) => step.name === name)!), name).toBeGreaterThan(gateAt);
    }
    expect(runs).not.toContain("⚠ tests red");
    expect(runs).not.toContain("checks red");
    const body = steps.find((step) => step.name === "Build the PR body")!;
    expect(body.run).not.toContain("❌");
    expect(body.run).not.toContain("✅");
    expect(runs).not.toContain("--auto");
    expect(runs).not.toContain("gh pr merge");
  });

  test("a red run publishes nothing: the verdict gate exits non-zero before any push", () => {
    expect(verdict("success", "failure", "").green).toBe(false);
    expect(verdict("failure", "success", "").green).toBe(false);
    expect(verdict("success", "success", " 10 pass\n 3 fail\n").green).toBe(false);
    expect(verdict("success", "success", " 5679 pass\n 0 fail\n").green).toBe(true);
  });

  test("the test step's exit status is the test's, not `tee`'s", () => {
    const test = byId.get("test")!;
    if (/\|\s*tee\b/.test(test.run!)) expect(test.run).toMatch(/set -o pipefail/);
    expect(test.run).toContain('"${RUNNER_TEMP}/test.log"');
    const lostStatus = verdict("success", "success", " 5679 pass\n 79 fail\n");
    expect(lostStatus.green).toBe(false);
    expect(lostStatus.reason).toContain("79");
  });

  test("a red run performs no git push, gate status or PR step (stubbed tools)", () => {
    const gate = byId.get("gate")!;
    const push = steps.find((step) => step.name === "Commit and force-update the refresh branch")!;
    const status = steps.find((step) => step.name === "Publish the gate status")!;
    const pr = steps.find((step) => step.name === "Open or update the refresh PR")!;
    const verdictScript = join(REPO_ROOT, "scripts/provider-catalog/pr-verdict.ts");

    const chain = (log: string, typecheck: string, test: string): { code: number; calls: string[] } => {
      const dir = mkdtempSync(join(tmpdir(), "publish-"));
      try {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        const record = join(dir, "argv.log");
        const outputPath = join(dir, "github-output");
        for (const tool of ["git", "gh"]) {
          writeFileSync(
            join(bin, tool),
            `#!/bin/sh\nprintf '%s %s\\n' ${JSON.stringify(tool)} "$*" >> ${JSON.stringify(record)}\n` +
              `case "$*" in\n  *"pr list"*) echo "" ;;\n  *"rev-parse HEAD"*) echo "deadbeef" ;;\nesac\n`,
          );
          chmodSync(join(bin, tool), 0o755);
        }
        writeFileSync(join(dir, "test.log"), log);
        writeFileSync(join(dir, "pr-body.md"), "body\n");
        const gateRun = gate.run!.replace("scripts/provider-catalog/pr-verdict.ts", verdictScript);
        expect(gateRun).not.toContain("bun run scripts/");
        const script = [
          `RUNNER_TEMP=${JSON.stringify(dir)}`,
          `GITHUB_OUTPUT=${JSON.stringify(outputPath)}`,
          "BRANCH=chore/catalog-refresh",
          "GITHUB_REPOSITORY=owner/repo",
          `TYPECHECK_OUTCOME=${typecheck}`,
          `TEST_OUTCOME=${test}`,
          gateRun,
          push.run,
          `export PUSHED_SHA=$(sed -n 's/^sha=//p' "$GITHUB_OUTPUT")`,
          status.run,
          pr.run,
        ].join("\n");
        const proc = Bun.spawnSync(["bash", "-e", "-c", script], {
          cwd: dir,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "x" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const calls = existsSync(record)
          ? readFileSync(record, "utf8").split("\n").filter((line) => line !== "")
          : [];
        return { code: proc.exitCode ?? -1, calls };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    for (const red of [
      chain(" 1 pass\n 0 fail\n", "failure", "success"),
      chain(" 1 pass\n 79 fail\n", "success", "success"),
    ]) {
      expect(red.code).not.toBe(0);
      expect(red.calls.filter((line) => line.includes("push"))).toEqual([]);
      expect(red.calls.filter((line) => line.includes("/statuses/"))).toEqual([]);
      expect(red.calls.filter((line) => line.includes("pr create"))).toEqual([]);
      expect(red.calls.filter((line) => line.includes("pr edit"))).toEqual([]);
    }

    const green = chain(" 5679 pass\n 0 fail\n", "success", "success");
    expect(green.code, JSON.stringify(green.calls)).toBe(0);
    const pushAt = green.calls.findIndex((line) => line.includes("push --force origin chore/catalog-refresh"));
    expect(pushAt).toBeGreaterThan(-1);
    const statusCall = green.calls.find((line) => line.includes("repos/owner/repo/statuses/deadbeef")) ?? "";
    const statusAt = green.calls.indexOf(statusCall);
    expect(statusAt).toBeGreaterThan(pushAt);
    expect(statusCall).toContain("context=catalog-refresh-gate");
    expect(statusCall).toContain("state=success");
    expect(green.calls.some((line) => line.includes("pr create"))).toBe(true);
  });

  test("the gate status is bound to the pushed commit and cannot fail open", () => {
    const gate = byId.get("gate")!;
    const push = steps.find((step) => step.name === "Commit and force-update the refresh branch")!;
    const status = steps.find((step) => step.name === "Publish the gate status")!;
    expect(gate["continue-on-error"]).toBeUndefined();
    expect(push.id).toBe("publish");
    const gateAt = steps.indexOf(gate);
    const pushAt = steps.indexOf(push);
    const statusAt = steps.indexOf(status);
    expect(statusAt).toBeGreaterThan(pushAt);
    expect(statusAt).toBeGreaterThan(gateAt);
    expect(status.if).toBe("steps.diff.outputs.changed == 'true'");
    expect(status.env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(status.env?.PUSHED_SHA).toBe("${{ steps.publish.outputs.sha }}");
    expect(JSON.stringify(status)).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    expect(JSON.stringify(status)).not.toMatch(/APP_TOKEN|app-token/);

    // With no published commit, the status step must stop before calling gh.
    const dir = mkdtempSync(join(tmpdir(), "gate-status-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const record = join(dir, "argv.log");
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(record)}\n`,
      );
      chmodSync(join(bin, "gh"), 0o755);
      const proc = Bun.spawnSync(["bash", "-e", "-c", status.run!], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_TOKEN: "x",
          GITHUB_REPOSITORY: "owner/repo",
          PUSHED_SHA: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).not.toBe(0);
      expect(existsSync(record)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("every trigger builds from the default branch, never from a dispatched feature branch", () => {
    const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout"))!;
    expect(checkout.with?.ref).toContain("github.event.repository.default_branch");
  });

  test("the PR body reports catalog removals and the pin movement", () => {
    const body = steps.find((step) => step.name === "Build the PR body")!;
    expect(body.run).toContain("git show \"origin/main:src/contracts/provider-catalog.generated.ts\"");
    expect(body.run).toContain("scripts/provider-catalog/catalog-changes.ts");
    expect(body.run).toContain("## Catalog removals");
    expect(body.run).toContain("## SDK pins");
    expect(byId.has("pins")).toBe(true);
    expect(byId.get("pins")!.run).toContain("scripts/provider-catalog/bump-pins.ts");
  });

  test("an unpublished SDK version does not fail the run", () => {
    const latest = steps.find((step) => step.name === "Resolve the newest published SDK versions")!;
    expect(latest.run).toContain("set +e");
    expect(latest.run).toContain("unknown");
    expect(byId.get("pins")!.run).toContain('"$OMP_LATEST" != "unknown"');
    expect(byId.get("pins")!.run).toContain('"$ENGINE_LATEST" != "unknown"');
    expect(latest.run).toContain('npm view "@mstar-harness/cli@${ENGINE}" version');
    expect(byId.get("pins")!.run).toContain('"$CLI_STATE" != "available"');
    const pins = byId.get("pins")!.run!;
    const tagGuard = pins.indexOf('refs/tags/v${ENGINE_LATEST}^{}');
    const setEngine = pins.indexOf('ENGINE_ARG="$ENGINE_LATEST"');
    expect(tagGuard).toBeGreaterThan(-1);
    expect(setEngine).toBeGreaterThan(tagGuard);
    const missing = pins.slice(pins.indexOf('if [ -z "$REF" ]'), setEngine);
    expect(missing).not.toContain('ENGINE_ARG=');
    expect(pins).toContain("holding the pins");
  });

  test("the pins step delegates to bump-pins, which owns every lock beside a manifest", () => {
    const pins = byId.get("pins")!.run!;
    expect(pins).toContain("scripts/provider-catalog/bump-pins.ts");
    expect(pins).not.toContain("bun install --lockfile-only");
    expect(pins).toContain("PINS=(");
    expect(pins).toContain("git checkout -- \"${PINS[@]}\"");
    for (const path of ["package.json", "bun.lock", "packages/runner/package.json", "packages/runner/bun.lock"]) {
      expect(pins, path).toContain(path);
    }
  });
});
