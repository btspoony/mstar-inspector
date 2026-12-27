import { describe, expect, test } from "bun:test";
import {
  pullRequestBaseShaCommand,
  repoBaseRulesContentCommand,
  repoBaseRulesSizeCommand,
  REPO_BASE_RULES_BASE64_MAX_CHARS,
  REPO_BASE_RULES_MAX_BYTES,
} from "../../src/pipeline/gitops";
import { fetchRepoBaseRules } from "../../src/pipeline/review-attempt-execution";
import { REDACTED } from "../../src/pipeline/redact";
import {
  parseReviewPolicyInput,
  REPO_BASE_RULES_MAX_CHARS,
} from "../../packages/shared/src/review-rules";
import type { ReviewSandbox } from "../../src/pipeline/sandbox";

const OWNER = "acme";
const REPO = "widgets";
const PR_NUMBER = 42;
const BASE_SHA = "b".repeat(40);
const ENV = { GH_TOKEN: "ghs_installation_token" };
const TIMEOUT_MS = 4_321;
const DEADLINE_EPOCH_MS = 1_900_000_000_000;

const BASE_SHA_CMD = pullRequestBaseShaCommand(OWNER, REPO, PR_NUMBER);
const SIZE_FIRST = repoBaseRulesSizeCommand(OWNER, REPO, ".mstar-inspector.md", BASE_SHA);
const CONTENT_FIRST = repoBaseRulesContentCommand(OWNER, REPO, ".mstar-inspector.md", BASE_SHA);
const SIZE_SECOND = repoBaseRulesSizeCommand(OWNER, REPO, ".github/mstar-inspector.md", BASE_SHA);
const CONTENT_SECOND = repoBaseRulesContentCommand(OWNER, REPO, ".github/mstar-inspector.md", BASE_SHA);

type Answer = { stdout?: string; stderr?: string; exitCode?: number };
type Call = {
  cmd: string;
  opts:
    | { env?: Record<string, string>; timeout?: number; deadlineEpochMs?: number }
    | undefined;
};

const b64 = (value: string | Uint8Array): string => Buffer.from(value).toString("base64");

function harness(handler: (cmd: string, index: number) => Answer | Promise<Answer>) {
  const calls: Call[] = [];
  const sandbox: Pick<ReviewSandbox, "runCommand"> = {
    runCommand: async (cmd, opts) => {
      calls.push({ cmd, opts });
      const answer = await handler(cmd, calls.length - 1);
      return {
        stdout: answer.stdout ?? "",
        stderr: answer.stderr ?? "",
        exitCode: answer.exitCode ?? 0,
      };
    },
  };
  const result = fetchRepoBaseRules(sandbox, {
    owner: OWNER,
    repo: REPO,
    prNumber: PR_NUMBER,
    env: ENV,
    secretValues: ["exact-secret-value-xyz"],
    timeoutMs: () => TIMEOUT_MS,
    deadlineEpochMs: DEADLINE_EPOCH_MS,
  });
  return { calls, result };
}

function filesHandler(
  files: Record<string, { size: Answer; content: Answer }>,
): (cmd: string) => Answer {
  return (cmd) => {
    if (cmd === BASE_SHA_CMD) return { stdout: `${BASE_SHA}\n` };
    for (const [path, answers] of Object.entries(files)) {
      if (cmd === repoBaseRulesSizeCommand(OWNER, REPO, path as never, BASE_SHA)) return answers.size;
      if (cmd === repoBaseRulesContentCommand(OWNER, REPO, path as never, BASE_SHA)) return answers.content;
    }
    return { stdout: "", stderr: "unexpected command", exitCode: 1 };
  };
}

describe("fetchRepoBaseRules", () => {
  test("resolves the base commit SHA from the PR base endpoint and fetches the first allowlisted path from that SHA", async () => {
    const { calls, result } = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: "18\n" },
          content: { stdout: b64("Follow base rules\n") },
        },
      }),
    );

    expect(await result).toEqual({
      repoBaseRules: "Follow base rules",
      repoBaseRulesPath: ".mstar-inspector.md",
    });
    expect(calls.map((call) => call.cmd)).toEqual([BASE_SHA_CMD, SIZE_FIRST, CONTENT_FIRST]);
    expect(calls[0]!.cmd).toContain("/pulls/42' --jq '.base.sha'");
    expect(calls[1]!.cmd).toContain(`ref=${BASE_SHA}`);
    expect(calls[2]!.cmd).toContain(`ref=${BASE_SHA}`);
    for (const call of calls) {
      expect(call.opts).toEqual({
        env: ENV,
        timeout: TIMEOUT_MS,
        deadlineEpochMs: DEADLINE_EPOCH_MS,
      });
    }
  });

  test("falls through when the first allowlisted path is a 0-byte file with empty content", async () => {
    const { calls, result } = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "0\n" }, content: { stdout: "" } },
        ".github/mstar-inspector.md": {
          size: { stdout: "10\n" },
          content: { stdout: b64("second ok\n") },
        },
      }),
    );

    expect(await result).toEqual({
      repoBaseRules: "second ok",
      repoBaseRulesPath: ".github/mstar-inspector.md",
    });
    expect(calls.map((call) => call.cmd)).toEqual([
      BASE_SHA_CMD,
      SIZE_FIRST,
      CONTENT_FIRST,
      SIZE_SECOND,
      CONTENT_SECOND,
    ]);
    for (const call of calls) {
      expect(call.opts).toEqual({
        env: ENV,
        timeout: TIMEOUT_MS,
        deadlineEpochMs: DEADLINE_EPOCH_MS,
      });
    }
  });

  test("skips content that sanitizes to blank and only returns parseReviewPolicyInput-valid rules", async () => {
    const blankOnly = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "3\n" }, content: { stdout: b64("\x00 \x00") } },
      }),
    );
    expect(await blankOnly.result).toBeUndefined();

    const blankThenValid = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "3\n" }, content: { stdout: b64("\x00 \x00") } },
        ".github/mstar-inspector.md": {
          size: { stdout: "9\n" },
          content: { stdout: b64("  next ok\n") },
        },
      }),
    );
    const fetched = await blankThenValid.result;
    if (fetched === undefined) throw new Error("expected second path rules");
    expect(fetched).toEqual({
      repoBaseRules: "next ok",
      repoBaseRulesPath: ".github/mstar-inspector.md",
    });
    expect(
      parseReviewPolicyInput({
        repoBaseRules: fetched.repoBaseRules,
        repoBaseRulesPath: fetched.repoBaseRulesPath,
      }),
    ).toEqual({ ok: true, value: fetched });
  });

  test("tries .mstar-inspector.md then .github/mstar-inspector.md and the first non-empty path wins", async () => {
    const firstAbsent = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "\n" }, content: { stdout: b64("unused") } },
        ".github/mstar-inspector.md": {
          size: { stdout: "9\n" },
          content: { stdout: b64("second ok") },
        },
      }),
    );
    expect(await firstAbsent.result).toEqual({
      repoBaseRules: "second ok",
      repoBaseRulesPath: ".github/mstar-inspector.md",
    });
    expect(firstAbsent.calls.map((call) => call.cmd)).toEqual([
      BASE_SHA_CMD,
      SIZE_FIRST,
      SIZE_SECOND,
      CONTENT_SECOND,
    ]);

    const firstWhitespace = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "3\n" }, content: { stdout: b64("  \n\t") } },
        ".github/mstar-inspector.md": {
          size: { stdout: "4\n" },
          content: { stdout: b64("next") },
        },
      }),
    );
    expect(await firstWhitespace.result).toEqual({
      repoBaseRules: "next",
      repoBaseRulesPath: ".github/mstar-inspector.md",
    });

    const firstPresent = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "5\n" }, content: { stdout: b64("first") } },
        ".github/mstar-inspector.md": { size: { stdout: "6\n" }, content: { stdout: b64("second") } },
      }),
    );
    expect(await firstPresent.result).toEqual({
      repoBaseRules: "first",
      repoBaseRulesPath: ".mstar-inspector.md",
    });
    expect(firstPresent.calls.map((call) => call.cmd)).toEqual([BASE_SHA_CMD, SIZE_FIRST, CONTENT_FIRST]);
  });

  test("scrubs secret shapes and exact token values before returning rules", async () => {
    const shapeSecret = `ghp_${"abcdef1234567890"}`;
    const raw = `use ${shapeSecret} and exact-secret-value-xyz here`;
    const { result } = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: `${raw.length}\n` },
          content: { stdout: b64(raw) },
        },
      }),
    );
    const fetched = await result;
    expect(fetched?.repoBaseRules).toBe(`use ${REDACTED} and ${REDACTED} here`);
    expect(fetched?.repoBaseRules).not.toContain(shapeSecret);
    expect(fetched?.repoBaseRules).not.toContain("exact-secret-value-xyz");
  });

  test("bounds stored rules to 4000 chars without splitting a surrogate pair", async () => {
    const emojiBoundary = `${"q".repeat(REPO_BASE_RULES_MAX_CHARS - 1)}😀tail`;
    const atBoundary = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: `${Buffer.byteLength(emojiBoundary)}\n` },
          content: { stdout: b64(emojiBoundary) },
        },
      }),
    );
    const bounded = await atBoundary.result;
    expect(bounded?.repoBaseRules).toBe("q".repeat(REPO_BASE_RULES_MAX_CHARS - 1));
    expect(bounded?.repoBaseRules).not.toMatch(/[\uD800-\uDFFF]/);

    const longAscii = "x".repeat(REPO_BASE_RULES_MAX_CHARS + 500);
    const plain = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: `${longAscii.length}\n` },
          content: { stdout: b64(longAscii) },
        },
      }),
    );
    expect((await plain.result)?.repoBaseRules).toBe("x".repeat(REPO_BASE_RULES_MAX_CHARS));
  });

  test("fails open to undefined when the base SHA lookup fails, is empty, or is not a complete SHA", async () => {
    for (const answer of [
      { stdout: "", stderr: "gh: HTTP 404", exitCode: 1 },
      { stdout: "\n" },
      { stdout: "null\n" },
      { stdout: `${"c".repeat(7)}\n` },
    ]) {
      const { calls, result } = harness((cmd) => {
        if (cmd === BASE_SHA_CMD) return answer;
        return { stdout: "", exitCode: 1 };
      });
      expect(await result).toBeUndefined();
      expect(calls).toHaveLength(1);
    }
  });

  test("fails open to undefined on 404/absent or non-file answers for both paths", async () => {
    const absent = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "", stderr: "gh: Not Found", exitCode: 1 }, content: { stdout: "" } },
        ".github/mstar-inspector.md": { size: { stdout: "", stderr: "gh: Not Found", exitCode: 1 }, content: { stdout: "" } },
      }),
    );
    expect(await absent.result).toBeUndefined();
    expect(absent.calls.map((call) => call.cmd)).toEqual([
      BASE_SHA_CMD,
      SIZE_FIRST,
      SIZE_SECOND,
    ]);

    const nonFile = harness(
      filesHandler({
        ".mstar-inspector.md": { size: { stdout: "\n" }, content: { stdout: b64("ignored") } },
        ".github/mstar-inspector.md": { size: { stdout: "\n" }, content: { stdout: b64("ignored") } },
      }),
    );
    expect(await nonFile.result).toBeUndefined();
    expect(nonFile.calls).toHaveLength(3);
  });

  test("fails open immediately when the size exceeds the raw byte cap, without fetching content or the second path", async () => {
    const { calls, result } = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: `${REPO_BASE_RULES_MAX_BYTES + 1}\n` },
          content: { stdout: b64("never") },
        },
        ".github/mstar-inspector.md": { size: { stdout: "1\n" }, content: { stdout: b64("never") } },
      }),
    );
    expect(await result).toBeUndefined();
    expect(calls.map((call) => call.cmd)).toEqual([BASE_SHA_CMD, SIZE_FIRST]);
  });

  test("fails open immediately when content grows past the base64 or decoded byte bound (TOCTOU)", async () => {
    const cappedChars = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: "10\n" },
          content: { stdout: "A".repeat(REPO_BASE_RULES_BASE64_MAX_CHARS + 1) },
        },
        ".github/mstar-inspector.md": { size: { stdout: "1\n" }, content: { stdout: b64("never") } },
      }),
    );
    expect(await cappedChars.result).toBeUndefined();
    expect(cappedChars.calls).toHaveLength(3);

    const grownBytes = b64(new Uint8Array(REPO_BASE_RULES_MAX_BYTES + 1).fill(0x61));
    expect(grownBytes.length).toBeLessThanOrEqual(REPO_BASE_RULES_BASE64_MAX_CHARS);
    const decodedOver = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: "10\n" },
          content: { stdout: grownBytes },
        },
        ".github/mstar-inspector.md": { size: { stdout: "1\n" }, content: { stdout: b64("never") } },
      }),
    );
    expect(await decodedOver.result).toBeUndefined();
    expect(decodedOver.calls).toHaveLength(3);
  });

  test("accepts a line-wrapped base64 near-cap payload and rejects a wrapped overflow", async () => {
    const wrap60 = (value: string) => value.replace(/(.{60})/g, "$1\n");
    const nearCap = b64("😀".repeat(4_000));
    expect(Buffer.byteLength("😀".repeat(4_000))).toBe(REPO_BASE_RULES_MAX_BYTES);
    expect(nearCap.length).toBe(REPO_BASE_RULES_BASE64_MAX_CHARS);
    const accepted = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: `${REPO_BASE_RULES_MAX_BYTES}\n` },
          content: { stdout: wrap60(nearCap) },
        },
      }),
    );
    const acceptedResult = await accepted.result;
    expect(acceptedResult?.repoBaseRulesPath).toBe(".mstar-inspector.md");
    expect(acceptedResult?.repoBaseRules.length).toBeGreaterThan(0);

    const overflow = harness(
      filesHandler({
        ".mstar-inspector.md": {
          size: { stdout: "10\n" },
          content: { stdout: wrap60("A".repeat(REPO_BASE_RULES_BASE64_MAX_CHARS + 1)) },
        },
        ".github/mstar-inspector.md": { size: { stdout: "1\n" }, content: { stdout: b64("never") } },
      }),
    );
    expect(await overflow.result).toBeUndefined();
    expect(overflow.calls).toHaveLength(3);
  });

  test("fails open immediately on invalid base64, invalid UTF-8, or a content API error", async () => {
    for (const content of [
      { stdout: "!!!not-base64!!!" },
      { stdout: b64(new Uint8Array([0xff, 0xfe])) },
      { stdout: "", stderr: "gh: HTTP 500", exitCode: 1 },
      { stdout: "\n", stderr: "gh: HTTP 404", exitCode: 1 },
      { stdout: b64("partial"), stderr: "gh: HTTP 500", exitCode: 1 },
    ]) {
      const { calls, result } = harness(
        filesHandler({
          ".mstar-inspector.md": { size: { stdout: "10\n" }, content },
          ".github/mstar-inspector.md": { size: { stdout: "1\n" }, content: { stdout: b64("never") } },
        }),
      );
      expect(await result).toBeUndefined();
      expect(calls.map((call) => call.cmd)).toEqual([BASE_SHA_CMD, SIZE_FIRST, CONTENT_FIRST]);
    }
  });

  test("fails open to undefined on thrown transport/timeout errors", async () => {
    const baseThrow = harness((cmd) => {
      if (cmd === BASE_SHA_CMD) throw new Error("exec timeout after 4321ms");
      return { stdout: "" };
    });
    expect(await baseThrow.result).toBeUndefined();
    expect(baseThrow.calls).toHaveLength(1);

    const contentThrow = harness((cmd) => {
      if (cmd === BASE_SHA_CMD) return { stdout: `${BASE_SHA}\n` };
      if (cmd === SIZE_FIRST) return { stdout: "10\n" };
      if (cmd === CONTENT_FIRST) throw new Error("command timed out");
      return { stdout: "" };
    });
    expect(await contentThrow.result).toBeUndefined();
    expect(contentThrow.calls.map((call) => call.cmd)).toEqual([BASE_SHA_CMD, SIZE_FIRST, CONTENT_FIRST]);
  });
});
