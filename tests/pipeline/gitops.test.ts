
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  BOUNDED_READ_ABSENT_FLAG,
  boundedFileReadCommand,
  buildGitOpsCommands,
  checkedOutShaCommand,
  cloneCommand,
  compareGateCommand,
  DIFF_PATH,
  DIFF_PREFETCH_MAX_BYTES,
  diffCommand,
  fetchDepthOneCommand,
  gitTransportEnv,
  incrementDiffCommand,
  isDiffTooLarge,
  issueViewCommand,
  localDiffCommand,
  mergeBaseCommand,
  numstatCommand,
  parseCompareGate,
  prBodyCommand,
  preemptSignalCommand,
  processEvidenceDir,
  pullRequestBaseRefCommand,
  pullRequestBaseShaCommand,
  readRecheckCommand,
  readRecheckHeadCatalogCommand,
  readRecheckStatusCommand,
  readReportCommand,
  repoBaseRulesContentCommand,
  repoBaseRulesSizeCommand,
  REPO_BASE_RULES_BASE64_MAX_CHARS,
  REPO_BASE_RULES_MAX_BYTES,
  runnerCommand,
} from "../../src/pipeline/gitops";
import { shellCommand } from "../../src/pipeline/shell-command";
import { RECHECK_FILE_MAX_BYTES } from "../../packages/shared/src/recheck-wire";
import { REPORT_FILE_MAX_BYTES } from "../../packages/shared/src/report-wire";

describe("gitops command builders", () => {
  test("pullRequestBaseShaCommand, repoBaseRulesSizeCommand, and repoBaseRulesContentCommand emit base-SHA Contents API commands", () => {
    const sha = "a".repeat(40);
    expect(pullRequestBaseShaCommand("acme", "widgets", 42)).toBe(
      shellCommand("gh api 'repos/acme/widgets/pulls/42' --jq '.base.sha'"),
    );
    expect(repoBaseRulesSizeCommand("acme", "widgets", ".mstar-inspector.md", sha)).toBe(
      shellCommand(
        `gh api 'repos/acme/widgets/contents/.mstar-inspector.md?ref=${sha}' --jq 'if type == "object" and .type == "file" then .size else "" end'`,
      ),
    );
    expect(repoBaseRulesSizeCommand("acme", "widgets", ".github/mstar-inspector.md", sha)).toBe(
      shellCommand(
        `gh api 'repos/acme/widgets/contents/.github/mstar-inspector.md?ref=${sha}' --jq 'if type == "object" and .type == "file" then .size else "" end'`,
      ),
    );
    expect(repoBaseRulesContentCommand("acme", "widgets", ".mstar-inspector.md", sha)).toBe(
      shellCommand(
        `out=$(gh api 'repos/acme/widgets/contents/.mstar-inspector.md?ref=${sha}' --jq '.content') || exit $?; printf '%s' "$out" | tr -d '\\n' | head -c '${REPO_BASE_RULES_BASE64_MAX_CHARS + 1}'`,
      ),
    );
    expect(REPO_BASE_RULES_MAX_BYTES).toBe(16_000);
    expect(REPO_BASE_RULES_BASE64_MAX_CHARS).toBe(21_336);
  });

  test("repoBaseRulesContentCommand propagates gh's exit status, strips base64 line wraps, and caps stdout at the base64 bound plus one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mstar-base-rules-content-"));
    try {
      await Bun.write(
        join(dir, "gh"),
        `#!/bin/sh\n[ -n "$GH_ANSWER_FILE" ] && cat "$GH_ANSWER_FILE"\nexit "\${GH_EXIT:-0}"\n`,
      );
      Bun.spawnSync(["chmod", "+x", join(dir, "gh")]);
      const command = repoBaseRulesContentCommand("acme", "widgets", ".mstar-inspector.md", "a".repeat(40));
      const run = async (env: Record<string, string>) => {
        const proc = Bun.spawn(["sh", "-c", command], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
        });
        return { exitCode: await proc.exited, stdout: await new Response(proc.stdout).text() };
      };

      const failed = await run({ GH_EXIT: "7" });
      expect(failed.exitCode).toBe(7);
      expect(failed.stdout).toBe("");

      const answer = join(dir, "answer.b64");
      await Bun.write(answer, "QUJD\n");
      const ok = await run({ GH_EXIT: "0", GH_ANSWER_FILE: answer });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toBe("QUJD");

      const cap = REPO_BASE_RULES_BASE64_MAX_CHARS + 1;
      const wrap60 = (value: string) => value.replace(/(.{60})/g, "$1\n");
      const nearCap = Buffer.from("😀".repeat(4_000)).toString("base64");
      expect(Buffer.byteLength("😀".repeat(4_000))).toBe(16_000);
      expect(nearCap.length).toBe(REPO_BASE_RULES_BASE64_MAX_CHARS);
      await Bun.write(answer, wrap60(nearCap));
      const accepted = await run({ GH_EXIT: "0", GH_ANSWER_FILE: answer });
      expect(accepted.exitCode).toBe(0);
      expect(accepted.stdout).toBe(nearCap);

      await Bun.write(answer, wrap60("A".repeat(cap + 500)));
      const capped = await run({ GH_EXIT: "0", GH_ANSWER_FILE: answer });
      expect(capped.exitCode).toBe(0);
      expect(capped.stdout.length).toBe(cap);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the base-rules builders reject unsafe owner/repo, prNumber, sha, and non-allowlisted paths", () => {
    const sha = "a".repeat(40);
    for (const [owner, repo] of [
      ["acme; rm -rf /", "widgets"],
      ["acme", "widgets'"],
      ["ac me", "widgets"],
      ["", "widgets"],
    ] as const) {
      expect(() => pullRequestBaseShaCommand(owner, repo, 42)).toThrow(/unsafe (owner|repo)/);
      expect(() => repoBaseRulesSizeCommand(owner, repo, ".mstar-inspector.md", sha)).toThrow(
        /unsafe (owner|repo)/,
      );
      expect(() => repoBaseRulesContentCommand(owner, repo, ".mstar-inspector.md", sha)).toThrow(
        /unsafe (owner|repo)/,
      );
    }
    for (const prNumber of [0, -1, 1.5, Number.NaN]) {
      expect(() => pullRequestBaseShaCommand("acme", "widgets", prNumber)).toThrow(/unsafe prNumber/);
    }
    for (const badSha of ["", "main", "c".repeat(7), "g".repeat(40), `${sha}\n`, `${sha}'`]) {
      expect(() => repoBaseRulesSizeCommand("acme", "widgets", ".mstar-inspector.md", badSha)).toThrow();
      expect(() => repoBaseRulesContentCommand("acme", "widgets", ".mstar-inspector.md", badSha)).toThrow();
    }
    for (const badPath of [
      "README.md",
      "docs/rules.md",
      ".mstar-inspector.md/../secret",
      ".github/mstar-inspector.md ",
      "",
    ]) {
      expect(() =>
        repoBaseRulesSizeCommand("acme", "widgets", badPath as never, sha),
      ).toThrow(/unsafe repo base rules path/);
      expect(() =>
        repoBaseRulesContentCommand("acme", "widgets", badPath as never, sha),
      ).toThrow(/unsafe repo base rules path/);
    }
  });

  test("valid inputs produce single-quoted, allowlisted commands", () => {
    expect(cloneCommand("acme", "widgets", 42, "/workspace/repo")).toBe(
      shellCommand(
        [
          "rm -rf '/workspace/repo'",
          "git init '/workspace/repo'",
          "cd '/workspace/repo'",
          "git remote add origin 'https://github.com/acme/widgets.git'",
          "git fetch --depth 1 origin 'pull/42/head'",
          "git checkout FETCH_HEAD",
        ].join(" && "),
      ),
    );
    expect(checkedOutShaCommand("/workspace/repo")).toBe(shellCommand("git -C '/workspace/repo' rev-parse HEAD"));
    expect(diffCommand("acme", "widgets", 42, "/workspace/pr.diff")).toBe(
      shellCommand(
        "gh pr diff '42' --repo 'acme/widgets' > '/workspace/pr.diff' && " +
          `head -c '${DIFF_PREFETCH_MAX_BYTES}' '/workspace/pr.diff' && printf '\\n' && ` +
          `tail -c '+${DIFF_PREFETCH_MAX_BYTES + 1}' '/workspace/pr.diff' | head -c '1' | wc -c`,
      ),
    );
    expect(numstatCommand("/workspace/pr.diff")).toBe(shellCommand("git apply --numstat '/workspace/pr.diff'"));
    expect(runnerCommand("/opt/runner/packages/runner/src/runner.ts", "default", "/workspace/review-input.json")).toBe(
      shellCommand("bun run '/opt/runner/packages/runner/src/runner.ts' --level 'default' --input '/workspace/review-input.json'"),
    );
    expect(runnerCommand("/opt/runner/packages/runner/src/runner.ts", "quick", "/workspace/review-input.json")).toBe(
      shellCommand("bun run '/opt/runner/packages/runner/src/runner.ts' --level 'quick' --input '/workspace/review-input.json'"),
    );
  });

  test("readRecheckCommand bounds the read at RECHECK_FILE_MAX_BYTES and probes for overflow", () => {
    expect(readRecheckCommand("/tmp/mstar-recheck.json")).toBe(
      shellCommand(
        `head -c '${RECHECK_FILE_MAX_BYTES}' '/tmp/mstar-recheck.json' && printf '\\n' && ` +
          `tail -c '+${RECHECK_FILE_MAX_BYTES + 1}' '/tmp/mstar-recheck.json' | head -c '1' | wc -c`,
      ),
    );
  });

  test("the bounded read rejects metacharacter-laden and relative paths fail-closed", () => {
    for (const evil of [
      "/tmp/x; rm -rf /",
      "/tmp/$(id)",
      "/tmp/a b",
      "/tmp/recheck'",
      "relative/recheck.json",
      "",
    ]) {
      expect(() => readRecheckCommand(evil)).toThrow(/unsafe bounded read path/);
      expect(() => diffCommand("acme", "widgets", 42, evil)).toThrow(/unsafe bounded read path/);
    }
  });

  test("every bounded read emits content + newline + newline-terminated flag (P67-QC-006)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mstar-bounded-read-"));
    try {
      for (const read of [
        {
          name: "recheck-doc",
          maxBytes: RECHECK_FILE_MAX_BYTES,
          command: (path: string) => readRecheckCommand(path),
          fit: JSON.stringify({ schema: "mstar.recheck/v1", headSha: "x", results: [] }),
        },
        {
          name: "recheck-status",
          maxBytes: RECHECK_FILE_MAX_BYTES,
          command: (path: string) => readRecheckStatusCommand(path),
          fit: JSON.stringify({
            schema: "mstar.recheck-status/v1",
            headSha: "x",
            outcome: "ok",
            rejected: 0,
            rejected_row_ids: [],
            rejected_unnamed: 0,
            reason: null,
            error: null,
          }),
        },
        {
          name: "recheck-head-catalog",
          maxBytes: RECHECK_FILE_MAX_BYTES,
          command: (path: string) => readRecheckHeadCatalogCommand(path),
          fit: JSON.stringify({
            schema: "mstar.recheck-head-catalog/v1",
            headSha: "x",
            slices: [],
          }),
        },
        {
          name: "diff",
          maxBytes: DIFF_PREFETCH_MAX_BYTES,
          command: (path: string) => boundedFileReadCommand(path, DIFF_PREFETCH_MAX_BYTES),
          fit: "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,2 +1,3 @@\n+a\n b\n",
        },
        {
          name: "report",
          maxBytes: REPORT_FILE_MAX_BYTES,
          command: (path: string) => readReportCommand(path),
          fit: JSON.stringify({ schema: "mstar.report/v1" }),
        },
      ]) {
        const overflowText = "b".repeat(read.maxBytes + 1);
        const atBoundText = "b".repeat(read.maxBytes);
        for (const { label, text, flag, content } of [
          { label: "fits", text: read.fit, flag: "0", content: read.fit },
          { label: "at-bound", text: atBoundText, flag: "0", content: atBoundText },
          { label: "over-bound", text: overflowText, flag: "1", content: overflowText.slice(0, read.maxBytes) },
        ]) {
          const path = join(dir, `${read.name}-${label}.json`);
          await Bun.write(path, text);
          const proc = Bun.spawn(["sh", "-c", read.command(path)]);
          const stdout = await new Response(proc.stdout).text();
          expect(await proc.exited).toBe(0);
          expect(stdout.endsWith("\n")).toBe(true);
          const trimmed = stdout.trimEnd();
          expect(trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim()).toBe(flag);
          expect(trimmed.slice(0, trimmed.lastIndexOf("\n"))).toBe(content);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("compareGateCommand reads the verdict AND the merge/truncation facts through gh's --jq surface", () => {
    expect(compareGateCommand("acme", "widgets", "a".repeat(40), "b".repeat(40))).toBe(
      shellCommand(
        `gh api 'repos/acme/widgets/compare/${"a".repeat(40)}...${"b".repeat(40)}' --jq '{status: .status, merges: ([.commits[] | select((.parents | length) > 1)] | length), listed: (.commits | length), total: .total_commits}'`,
      ),
    );
  });

  test("parseCompareGate: only an ahead range with no merge and a complete commit list is branch work", () => {
    const cases: Array<[string, { status: string; branchWork: boolean } | null]> = [
      ['{"status":"ahead","merges":0,"listed":2,"total":2}', { status: "ahead", branchWork: true }],
      ['{"status":"ahead","merges":1,"listed":2,"total":2}', { status: "ahead", branchWork: false }],
      ['{"status":"ahead","merges":0,"listed":1,"total":2}', { status: "ahead", branchWork: false }],
      ['{"status":"behind","merges":0,"listed":2,"total":2}', { status: "behind", branchWork: false }],
      ['{"status":"diverged","merges":0,"listed":2,"total":2}', { status: "diverged", branchWork: false }],
      ['{"status":"identical","merges":0,"listed":2,"total":2}', { status: "identical", branchWork: false }],
      ['{"status":"ahead","merges":0,"listed":2,"total":null}', { status: "ahead", branchWork: false }],
      ["not json", null],
      ["{}", null],
      ['{"status":7}', null],
    ];
    for (const [stdout, expected] of cases) {
      expect(parseCompareGate(stdout)).toEqual(expected);
    }
  });

  test("incrementDiffCommand replaces the diff file only after a delivered capture, and flags an increment over the prefetch bound", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mstar-increment-"));
    try {
      const answer = join(dir, "answer.diff");
      const argv = join(dir, "gh-argv");
      await Bun.write(
        join(dir, "gh"),
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\n[ -n "$GH_ANSWER_FILE" ] && cat "$GH_ANSWER_FILE"\nexit "\${GH_EXIT:-0}"\n`,
      );
      Bun.spawnSync(["chmod", "+x", join(dir, "gh")]);

      const diffPath = join(dir, "pr.diff");
      const previous = "diff --git a/full b/full\n@@ -1 +1 @@\n-full\n+full\n";
      const increment = "diff --git a/delta b/delta\n@@ -1 +1 @@\n-a\n+b\n";
      const base = "a".repeat(40);
      const head = "b".repeat(40);
      const command = incrementDiffCommand("acme", "widgets", base, head, diffPath);
      const run = async (env: Record<string, string>) => {
        const proc = Bun.spawn(["sh", "-c", command], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
        });
        return { exitCode: await proc.exited, stdout: await new Response(proc.stdout).text() };
      };

      await Bun.write(diffPath, previous);
      const refused = await run({ GH_EXIT: "1" });
      expect(refused.exitCode).not.toBe(0);
      expect(await Bun.file(diffPath).text()).toBe(previous);

      await Bun.write(answer, increment);
      const delivered = await run({ GH_EXIT: "0", GH_ANSWER_FILE: answer });
      expect(delivered.exitCode).toBe(0);
      expect(await Bun.file(diffPath).text()).toBe(increment);
      const lines = delivered.stdout.trimEnd().split("\n");
      expect(lines.at(-1)!.trim()).toBe("0");
      expect(lines.slice(0, -1).join("\n")).toBe(increment);

      const overBound = `${increment}${"x".repeat(DIFF_PREFETCH_MAX_BYTES)}\n`;
      await Bun.write(answer, overBound);
      const overDelivered = await run({ GH_EXIT: "0", GH_ANSWER_FILE: answer });
      expect(overDelivered.exitCode).toBe(0);
      expect(await Bun.file(diffPath).text()).toBe(overBound);
      const overLines = overDelivered.stdout.trimEnd().split("\n");
      expect(overLines.at(-1)!.trim()).toBe("1");
      expect(overLines.slice(0, -1).join("\n")).toBe(overBound.slice(0, DIFF_PREFETCH_MAX_BYTES));

      expect(await Bun.file(argv).text()).toContain(`repos/acme/widgets/compare/${base}...${head}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the oversized-diff fallback resolves the base ref and merge base, then diffs the clone locally", () => {
    const head = "b".repeat(40);
    const mergeBase = "c".repeat(40);
    expect(pullRequestBaseRefCommand("acme", "widgets", 42)).toBe(
      shellCommand(`gh api 'repos/acme/widgets/pulls/42' --jq '.base.ref'`),
    );
    expect(mergeBaseCommand("acme", "widgets", "release/1.9", head)).toBe(
      shellCommand(`gh api 'repos/acme/widgets/compare/release/1.9...${head}' --jq '.merge_base_commit.sha'`),
    );
    expect(fetchDepthOneCommand("/workspace/repo", mergeBase)).toBe(
      shellCommand(`git -C '/workspace/repo' fetch --depth 1 origin '${mergeBase}'`),
    );
    expect(localDiffCommand("/workspace/repo", mergeBase, head, DIFF_PATH)).toBe(
      shellCommand(
        `git -C '/workspace/repo' diff '${mergeBase}' '${head}' > '${DIFF_PATH}' && ` +
          boundedFileReadCommand(DIFF_PATH, DIFF_PREFETCH_MAX_BYTES),
      ),
    );
  });

  test("isDiffTooLarge accepts the 406 ceiling token or GitHub's wording — an auth or transport fault is not it", () => {
    expect(
      isDiffTooLarge(
        "HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000) (https://api.github.com/repos/acme/widgets/pulls/42)",
      ),
    ).toBe(true);
    expect(isDiffTooLarge('{"message":"too_large"}')).toBe(true);
    expect(isDiffTooLarge("GraphQL: too_large")).toBe(true);
    expect(isDiffTooLarge("HTTP 406: Not Acceptable")).toBe(true);
    for (const other of [
      "",
      "HTTP 401: Bad credentials (https://api.github.com/repos/acme/widgets/pulls/42)",
      "HTTP 404: Not Found (https://api.github.com/repos/acme/widgets/pulls/42)",
      "dial tcp 140.82.112.3:443: connect: connection refused",
      "error: RPC failed; curl 56 GnuTLS recv error",
      "HTTP 401: Bad credentials (https://api.github.com/repos/acme/auth_too_large/pulls/42)",
      "HTTP 500: Server Error (https://api.github.com/repos/too_large/widgets/pulls/42)",
      "HTTP 404: Not Found (https://api.github.com/repos/acme/widgets/pulls/406)",
      "HTTP 422: too_larger request",
      "HTTP 4060: not a status",
    ]) {
      expect(isDiffTooLarge(other)).toBe(false);
    }
  });

  test("a base ref must stay a plain branch ref — traversal and option-form refs fail closed", () => {
    const head = "b".repeat(40);
    for (const evil of ["", "-main", "main..evil", "../../etc", "main; rm -rf /", "re lease", "main'", "`main`"]) {
      expect(() => mergeBaseCommand("acme", "widgets", evil, head)).toThrow(/unsafe base ref/);
    }
    expect(mergeBaseCommand("acme", "widgets", "release/1.9_hotfix", head)).toContain(
      "/compare/release/1.9_hotfix...",
    );
    for (const evil of ["", "ABC", "../../etc", "b".repeat(40) + ";rm -rf /", "zzzzzzz", "b".repeat(65)]) {
      expect(() => mergeBaseCommand("acme", "widgets", "main", evil)).toThrow(/unsafe head sha/);
      expect(() => fetchDepthOneCommand("/workspace/repo", evil)).toThrow(/unsafe fetch sha/);
      expect(() => localDiffCommand("/workspace/repo", evil, head, DIFF_PATH)).toThrow(/unsafe merge base sha/);
      expect(() => localDiffCommand("/workspace/repo", "c".repeat(40), evil, DIFF_PATH)).toThrow(/unsafe head sha/);
    }
  });

  test("gitTransportEnv is the ONE extraheader definition the clone and the fallback fetch share", () => {
    expect(gitTransportEnv("ghs_installation_token")).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa("x-access-token:ghs_installation_token")}`,
    });
  });

  test("gitTransportEnv adds GIT_SSL_CAINFO only when caInfo is given", () => {
    const caInfo = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
    const base = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa("x-access-token:ghs_installation_token")}`,
    };
    expect(gitTransportEnv("ghs_installation_token", { caInfo })).toEqual({
      ...base,
      GIT_SSL_CAINFO: caInfo,
    });
    expect(gitTransportEnv("ghs_installation_token", {})).toEqual(base);
    expect(gitTransportEnv("ghs_installation_token", { caInfo: "" })).toEqual(base);
  });

  test("compareGateCommand / incrementDiffCommand reject a non-hex sha before any shell string", () => {
    for (const evil of ["", "ABC", "../../etc", "a".repeat(40) + ";rm -rf /", "zzzzzzz", "a".repeat(65)]) {
      expect(() => compareGateCommand("acme", "widgets", evil, "b".repeat(40))).toThrow(/unsafe base sha/);
      expect(() => compareGateCommand("acme", "widgets", "a".repeat(40), evil)).toThrow(/unsafe head sha/);
      expect(() => incrementDiffCommand("acme", "widgets", evil, "b".repeat(40), DIFF_PATH)).toThrow(/unsafe base sha/);
      expect(() => incrementDiffCommand("acme", "widgets", "a".repeat(40), evil, DIFF_PATH)).toThrow(/unsafe head sha/);
    }
  });

  test("prBodyCommand / issueViewCommand read through gh's JSON surface, numbers guarded", () => {
    expect(prBodyCommand("acme", "widgets", 42)).toBe(
      shellCommand("gh pr view '42' --repo 'acme/widgets' --json body"),
    );
    expect(issueViewCommand("acme", "widgets", 7)).toBe(
      shellCommand("gh issue view '7' --repo 'acme/widgets' --json number,title,body"),
    );
    expect(() => issueViewCommand("acme", "widgets", 0)).toThrow(/unsafe prNumber/);
    expect(() => prBodyCommand("acme;rm", "widgets", 42)).toThrow(/unsafe owner/);
  });

  test("readReportCommand proves an absent document — a missing file is not a broken read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mstar-report-read-"));
    try {
      const path = join(dir, "report.json");
      const absent = Bun.spawn(["sh", "-c", readReportCommand(path)]);
      const absentStdout = await new Response(absent.stdout).text();
      expect(await absent.exited).toBe(0);
      const lines = absentStdout.trimEnd().split("\n");
      expect(lines.pop()?.trim()).toBe(BOUNDED_READ_ABSENT_FLAG);
      expect(lines.join("\n")).toBe("");

      const dirPath = join(dir, "as-directory");
      await mkdir(dirPath);
      const broken = Bun.spawn(["sh", "-c", readReportCommand(dirPath)], { stderr: "pipe" });
      expect(await broken.exited).not.toBe(0);
      expect(await new Response(broken.stdout).text()).toBe("");
      expect(await new Response(broken.stderr).text()).not.toBe("");

      expect(() => readReportCommand("/tmp/a b")).toThrow(/unsafe/);
      expect(() => readReportCommand("relative/report.json")).toThrow(/unsafe/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runnerCommand appends --report-out after --recheck-out (both optional, both quoted)", () => {
    expect(
      runnerCommand(
        "/opt/runner/packages/runner/src/runner.ts",
        "quick",
        "/workspace/review-input.json",
        "/tmp/mstar-recheck.json",
        "/tmp/mstar-report.json",
      ),
    ).toBe(
      shellCommand(
        "bun run '/opt/runner/packages/runner/src/runner.ts' --level 'quick' --input '/workspace/review-input.json' " +
          "--recheck-out '/tmp/mstar-recheck.json' --report-out '/tmp/mstar-report.json'",
      ),
    );
    expect(
      runnerCommand("/opt/runner/packages/runner/src/runner.ts", "quick", "/workspace/review-input.json", undefined, "/tmp/mstar-report.json"),
    ).toBe(
      shellCommand(
        "bun run '/opt/runner/packages/runner/src/runner.ts' --level 'quick' --input '/workspace/review-input.json' " +
          "--report-out '/tmp/mstar-report.json'",
      ),
    );
  });
  test("runnerCommand appends the optional --recheck-out flag quoted", () => {
    expect(
      runnerCommand("/opt/runner/packages/runner/src/runner.ts", "quick", "/workspace/review-input.json", "/tmp/mstar-recheck.json"),
    ).toBe(
      shellCommand(
        "bun run '/opt/runner/packages/runner/src/runner.ts' --level 'quick' --input '/workspace/review-input.json' " +
          "--recheck-out '/tmp/mstar-recheck.json'",
      ),
    );
  });

  test("buildGitOpsCommands accepts dotted/dashed GitHub names and a high pr number", () => {
    const cmds = buildGitOpsCommands({
      owner: "my-org.example",
      repo: "repo_name-2",
      prNumber: 7,
      cloneDir: "/workspace/repo",
      diffPath: "/workspace/pr.diff",
    });
    expect(cmds.clone).toContain("origin 'https://github.com/my-org.example/repo_name-2.git'");
    expect(cmds.clone).toContain("origin 'pull/7/head'");
    expect(cmds.checkedOutSha).toBe(shellCommand("git -C '/workspace/repo' rev-parse HEAD"));
    expect(cmds.diff).toContain("gh pr diff '7' --repo 'my-org.example/repo_name-2' > '/workspace/pr.diff'");
    expect(cmds.diff).toContain(boundedFileReadCommand("/workspace/pr.diff", DIFF_PREFETCH_MAX_BYTES));
    expect(cmds.numstat).toBe(shellCommand("git apply --numstat '/workspace/pr.diff'"));
  });

  describe("injection rejection (fail closed before any shell string is built)", () => {
    const evilOwners = [
      "acme;rm -rf /",
      "acme$(id)",
      "acme`id`",
      "ac me",
      "acme'",
      "acme&&echo pwned",
      "acme|cat /etc/passwd",
    ];
    const evilRepos = ["widgets;echo pwned", "widgets$(id)", "widgets`id`", "my repo", "widgets'", "widgets|sh"];
    const evilPrs = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];

    for (const owner of evilOwners) {
      test(`cloneCommand rejects owner ${JSON.stringify(owner)}`, () => {
        expect(() => cloneCommand(owner, "widgets", 42, "/workspace/repo")).toThrow(/unsafe owner/);
      });
      test(`diffCommand rejects owner ${JSON.stringify(owner)}`, () => {
        expect(() => diffCommand(owner, "widgets", 42, "/workspace/pr.diff")).toThrow(/unsafe owner/);
      });
    }
    for (const repo of evilRepos) {
      test(`cloneCommand rejects repo ${JSON.stringify(repo)}`, () => {
        expect(() => cloneCommand("acme", repo, 42, "/workspace/repo")).toThrow(/unsafe repo/);
      });
      test(`diffCommand rejects repo ${JSON.stringify(repo)}`, () => {
        expect(() => diffCommand("acme", repo, 42, "/workspace/pr.diff")).toThrow(/unsafe repo/);
      });
    }
    for (const pr of evilPrs) {
      test(`cloneCommand rejects prNumber ${String(pr)}`, () => {
        expect(() => cloneCommand("acme", "widgets", pr, "/workspace/repo")).toThrow(/unsafe prNumber/);
      });
    }

    test("buildGitOpsCommands rejects a metacharacter-laden owner before any command is built", () => {
      expect(() =>
        buildGitOpsCommands({
          owner: "acme;rm -rf /",
          repo: "widgets",
          prNumber: 42,
          cloneDir: "/workspace/repo",
          diffPath: "/workspace/pr.diff",
        }),
      ).toThrow(/unsafe owner/);
    });

    test("buildGitOpsCommands rejects a non-positive prNumber", () => {
      expect(() =>
        buildGitOpsCommands({
          owner: "acme",
          repo: "widgets",
          prNumber: -1,
          cloneDir: "/workspace/repo",
          diffPath: "/workspace/pr.diff",
        }),
      ).toThrow(/unsafe prNumber/);
    });
  });
});

describe("preemptSignalCommand", () => {
  test("preemptSignalCommand refuses a foreign boot (exit 6), a missing pid (exit 4) and a dead pid (gone), and signals the pgid only while alive", async () => {
    const root = await mkdtemp(join(tmpdir(), "mstar-preempt-signal-"));
    const attemptId = `preempt-test-${process.pid}-${Date.now()}`;
    const evidenceDir = processEvidenceDir(attemptId);
    try {
      const proc = join(root, "proc");
      await mkdir(join(proc, "sys", "kernel", "random"), { recursive: true });
      await Bun.write(join(proc, "sys", "kernel", "random", "boot_id"), "boot-1\n");
      const writeProc = async (pid: number, pgid: number) => {
        await mkdir(join(proc, String(pid)), { recursive: true });
        await Bun.write(join(proc, String(pid), "stat"), `${pid} (bun) S 1 ${pgid} 0 -1 0\n`);
      };
      await writeProc(4242, 4242);
      await writeProc(4343, 4343);
      const bin = join(root, "bin");
      await mkdir(bin, { recursive: true });
      const logPath = join(root, "kill.log");
      await Bun.write(
        join(bin, "kill"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\ncase "$1" in\n  -0) if [ "$2" = "$KILL_ALIVE_PID" ]; then exit 0; else exit 1; fi ;;\n  *) exit 0 ;;\nesac\n`,
      );
      Bun.spawnSync(["chmod", "+x", join(bin, "kill")]);
      await mkdir(evidenceDir, { recursive: true });
      const run = async (signal: "TERM" | "KILL", alivePid: number) => {
        await rm(logPath, { force: true });
        const child = Bun.spawn(
          ["/bin/bash", "-c", `enable -n kill\n${preemptSignalCommand(attemptId, signal)}`],
          {
            env: {
              ...process.env,
              MSTAR_PROC_ROOT: proc,
              PATH: `${bin}:${process.env.PATH ?? ""}`,
              KILL_ALIVE_PID: String(alivePid),
            },
          },
        );
        const stdout = await new Response(child.stdout).text();
        const exitCode = await child.exited;
        const log = (await Bun.file(logPath).exists())
          ? (await Bun.file(logPath).text()).trim().split("\n").filter(Boolean)
          : [];
        return { exitCode, stdout, log };
      };

      await Bun.write(join(evidenceDir, "boot"), "boot-other\n");
      await Bun.write(join(evidenceDir, "pid"), "4242\n");
      const foreign = await run("TERM", 4242);
      expect(foreign.exitCode).toBe(6);
      expect(foreign.log).toEqual([]);

      await Bun.write(join(evidenceDir, "boot"), "boot-1\n");
      await rm(join(evidenceDir, "pid"), { force: true });
      const missing = await run("TERM", 4242);
      expect(missing.exitCode).toBe(4);
      expect(missing.log).toEqual([]);

      await Bun.write(join(evidenceDir, "pid"), "4343\n");
      const dead = await run("KILL", 4242);
      expect(dead.exitCode).toBe(0);
      expect(dead.stdout).toBe("pid=4343 pgid=4343\ngone\n");
      expect(dead.log).toEqual(["-0 4343"]);

      await Bun.write(join(evidenceDir, "pid"), "4242\n");
      const term = await run("TERM", 4242);
      expect(term.exitCode).toBe(0);
      expect(term.stdout).toBe("pid=4242 pgid=4242\nsignalled\n");
      expect(term.log).toEqual(["-0 4242", "-TERM -4242"]);

      const kill = await run("KILL", 4242);
      expect(kill.exitCode).toBe(0);
      expect(kill.stdout).toBe("pid=4242 pgid=4242\nsignalled\n");
      expect(kill.log).toEqual(["-0 4242", "-KILL -4242"]);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(evidenceDir, { recursive: true, force: true });
    }
  });

  test("preemptSignalCommand refuses a non-numeric or non-positive pid/pgid before any kill", async () => {
    const root = await mkdtemp(join(tmpdir(), "mstar-preempt-signal-invalid-"));
    const attemptId = `preempt-test-invalid-${process.pid}-${Date.now()}`;
    const evidenceDir = processEvidenceDir(attemptId);
    try {
      const proc = join(root, "proc");
      await mkdir(join(proc, "sys", "kernel", "random"), { recursive: true });
      await Bun.write(join(proc, "sys", "kernel", "random", "boot_id"), "boot-1\n");
      const bin = join(root, "bin");
      await mkdir(bin, { recursive: true });
      const logPath = join(root, "kill.log");
      await Bun.write(join(bin, "kill"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\nexit 0\n`);
      Bun.spawnSync(["chmod", "+x", join(bin, "kill")]);
      await mkdir(evidenceDir, { recursive: true });
      await Bun.write(join(evidenceDir, "boot"), "boot-1\n");
      const run = async () => {
        await rm(logPath, { force: true });
        const child = Bun.spawn(
          ["/bin/bash", "-c", `enable -n kill\n${preemptSignalCommand(attemptId, "TERM")}`],
          {
            env: {
              ...process.env,
              MSTAR_PROC_ROOT: proc,
              PATH: `${bin}:${process.env.PATH ?? ""}`,
            },
          },
        );
        const stdout = await new Response(child.stdout).text();
        const exitCode = await child.exited;
        const log = (await Bun.file(logPath).exists())
          ? (await Bun.file(logPath).text()).trim().split("\n").filter(Boolean)
          : [];
        return { exitCode, stdout, log };
      };
      const writeStat = async (pid: number, pgid: string) => {
        await mkdir(join(proc, String(pid)), { recursive: true });
        await Bun.write(join(proc, String(pid), "stat"), `${pid} (bun) S 1 ${pgid} 0 -1 0\n`);
      };
      await writeStat(4242, "4242");
      for (const pid of ["", "abc", "../4242", "0", "-1"]) {
        await Bun.write(join(evidenceDir, "pid"), pid);
        const result = await run();
        expect(result.exitCode).toBe(4);
        expect(result.log).toEqual([]);
      }
      await Bun.write(join(evidenceDir, "pid"), "4242\n");
      for (const pgid of ["", "abc", "0", "1", "-5"]) {
        await writeStat(4242, pgid);
        const result = await run();
        expect(result.exitCode).toBe(4);
        expect(result.log).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(evidenceDir, { recursive: true, force: true });
    }
  });
});
