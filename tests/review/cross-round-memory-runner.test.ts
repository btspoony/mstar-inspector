import { describe, expect, test } from "bun:test";

import type { AgentRuntimeRunInput } from "../../packages/shared/src/runtime";
import type { PriorFinding } from "../../packages/shared/src/prior-findings-wire";
import { parseRunnerInput, hydrateArtifact } from "../../packages/runner/src/runner";
import { deepAssignment, seatAssignment } from "../../packages/runner/src/runtime-omp";
import { PLUGIN_ROOT_FIXTURE } from "./plugin-root-fixture";

const PRIOR_FINDING: PriorFinding = {
  state: "open",
  title: "Unbounded loop",
  filePath: "src/a.ts",
  lineStart: 10,
  lineEnd: 20,
};

describe("parseRunnerInput — priorFindings validation", () => {
  test("accepts and normalizes a valid priorFindings list", () => {
    const input = parseRunnerInput({
      capabilityHosts: [],
      priorFindings: [{ ...PRIOR_FINDING, feedbackSignal: "false_positive", feedbackNote: "intentional guard" }],
    });
    expect(input.priorFindings).toEqual([
      {
        ...PRIOR_FINDING,
        feedbackSignal: "false_positive",
        feedbackNote: "intentional guard",
      },
    ]);
  });

  test("absent priorFindings stays absent", () => {
    const input = parseRunnerInput({ capabilityHosts: [] });
    expect("priorFindings" in input).toBe(false);
  });

  test("rejects malformed priorFindings values with a named field error", () => {
    const invalid: unknown[] = [
      null,
      "findings",
      {},
      [null],
      [{ state: "bogus", title: "Unbounded loop" }],
      [{ state: "open", title: "   " }],
      [{ state: "open", title: "Unbounded loop", unknownKey: true }],
      [{ state: "open", title: "Unbounded loop", feedbackSignal: "helpful" }],
      [{ state: "open", title: "Unbounded loop", lineStart: 0 }],
      [{ state: "open", title: "Unbounded loop", lineStart: 5, lineEnd: 3 }],
      Array.from({ length: 31 }, () => ({ state: "open", title: "Unbounded loop" })),
    ];
    for (const priorFindings of invalid) {
      expect(() => parseRunnerInput({ capabilityHosts: [], priorFindings })).toThrow(
        /input JSON field `priorFindings`/,
      );
    }
  });
});

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const ATTEMPT = "attempt-runner-1";
const HEAD = "a".repeat(40);

type Fixture = {
  descriptor: Record<string, unknown>;
  manifest: Record<string, unknown>;
  chunks: Map<string, Uint8Array<ArrayBuffer>>;
  manifestUrl: string;
  chunkUrls: Map<string, string>;
};

async function fixture(preparedExtra: Record<string, unknown> = {}): Promise<Fixture> {
  const snapshot = {
    version: 1,
    ref: { attemptId: ATTEMPT },
    prepared: { headSha: HEAD, ...preparedExtra },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const digest = await sha256(bytes);
  const key = `review-input-chunks/${digest}`;
  const chunkUrl = `https://signed.example/${key}`;
  const manifest = {
    version: 1,
    attemptId: ATTEMPT,
    headSha: HEAD,
    bytes: bytes.byteLength,
    digest,
    chunks: [{ key, bytes: bytes.byteLength, digest }],
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const manifestUrl = "https://signed.example/manifest";
  return {
    manifest,
    chunks: new Map([[key, bytes]]),
    manifestUrl,
    chunkUrls: new Map([[key, chunkUrl]]),
    descriptor: {
      capabilityHosts: [],
      outerDeadlineEpochMs: Date.now() + 60_000,
      artifact: {
        kind: "manifest",
        attemptId: ATTEMPT,
        headSha: HEAD,
        bytes: bytes.byteLength,
        digest,
        recheckPresent: false,
        prContextPresent: false,
        url: manifestUrl,
        manifestBytes: manifestBytes.byteLength,
        manifestDigest: await sha256(manifestBytes),
        chunks: [{ key, bytes: bytes.byteLength, digest, url: chunkUrl }],
      },
    },
  };
}

function mockFetch(f: Fixture): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === f.manifestUrl) return new Response(JSON.stringify(f.manifest));
    for (const [key, signed] of f.chunkUrls.entries()) {
      if (signed === url) return new Response(f.chunks.get(key)!);
    }
    return new Response("missing", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("hydrateArtifact — priorFindings hydration", () => {
  test("hydrates validated priorFindings from the stored snapshot", async () => {
    const f = await fixture({ priorFindings: [PRIOR_FINDING] });
    mockFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
    await hydrateArtifact(input as never);
    expect(input.priorFindings).toEqual([PRIOR_FINDING]);
  });

  test("snapshots without priorFindings keep working", async () => {
    const f = await fixture();
    mockFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
    await hydrateArtifact(input as never);
    expect("priorFindings" in input).toBe(false);
  });

  test("refuses malformed priorFindings snapshots", async () => {
    const invalid: unknown[] = [
      "findings",
      {},
      [null],
      [{ state: "bogus", title: "Unbounded loop" }],
      [{ state: "open", title: "Unbounded loop", unknownKey: true }],
    ];
    for (const priorFindings of invalid) {
      const f = await fixture({ priorFindings });
      mockFetch(f);
      const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
      await expect(hydrateArtifact(input as never)).rejects.toThrow(/malformed prior findings/);
    }
  });
});

describe("parseRunnerInput and hydrateArtifact — prChangedPaths and ciStatus", () => {
  test("parses and hydrates valid optional fields", async () => {
    const parsed = parseRunnerInput({
      capabilityHosts: [],
      prChangedPaths: ["src/a.ts", "README.md"],
      ciStatus: "failing",
    });
    expect(parsed.prChangedPaths).toEqual(["src/a.ts", "README.md"]);
    expect(parsed.ciStatus).toBe("failing");

    const f = await fixture({ prChangedPaths: ["src/a.ts"], ciStatus: "green" });
    mockFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
    await hydrateArtifact(input as never);
    expect(input.prChangedPaths).toEqual(["src/a.ts"]);
    expect(input.ciStatus).toBe("green");
  });

  test("refuses malformed optional fields", () => {
    for (const prChangedPaths of ["src/a.ts", ["a\nb"], [""], [3]]) {
      expect(() => parseRunnerInput({ capabilityHosts: [], prChangedPaths })).toThrow(/prChangedPaths/);
    }
    for (const ciStatus of ["bogus", 1, null]) {
      expect(() => parseRunnerInput({ capabilityHosts: [], ciStatus })).toThrow(/ciStatus/);
    }
  });
});

const TEST_WORKTREE = "/workspace/clone";
const TEST_AUTH_STORAGE = { close: () => {}, kind: "in-memory-credential-store" } as never;

const BASE_INPUT: AgentRuntimeRunInput = {
  level: "quick",
  worktreePath: TEST_WORKTREE,
  reconFacts: ["acme/widgets#7", `head ${"b".repeat(40)}`, "10\t2\tsrc/a.ts"],
  modelSelectors: ["ark/deepseek-v4-flash"],
  agentDir: "/tmp/omp-agent-test",
  authStorage: TEST_AUTH_STORAGE,
};

const PROMPT_POLICY = { globs: [] as string[] };
const SEAT_PLAN = { domain: "src", seat: "src", scope: ["src/a.ts"] };

describe("prior_pr_findings prompt injection", () => {
  test("seatAssignment orders <untrusted_pr_context> then <prior_pr_findings> then <workspace_review_rules>", () => {
    const prompt = seatAssignment(
      {
        ...BASE_INPUT,
        prContext: { prBody: "Implements retry.", issues: [] },
        priorFindings: [PRIOR_FINDING],
        reviewPolicy: { customRules: "Use tabs." },
      },
      PLUGIN_ROOT_FIXTURE,
      SEAT_PLAN,
      PROMPT_POLICY,
    );
    const prContextAt = prompt.indexOf("<untrusted_pr_context>");
    const priorFindingsAt = prompt.indexOf("<prior_pr_findings>");
    const workspaceRulesAt = prompt.indexOf("<workspace_review_rules>");
    expect(prContextAt).toBeGreaterThan(-1);
    expect(priorFindingsAt).toBeGreaterThan(prContextAt);
    expect(workspaceRulesAt).toBeGreaterThan(priorFindingsAt);
    expect(prompt).toContain("Unbounded loop");
    expect(prompt.match(/<\/prior_pr_findings>/g)).toHaveLength(1);
  });

  test("deepAssignment orders <untrusted_pr_context> then <prior_pr_findings> then <workspace_review_rules>", async () => {
    const prompt = await deepAssignment(
      {
        ...BASE_INPUT,
        level: "deep",
        prContext: { prBody: "Implements retry.", issues: [] },
        priorFindings: [PRIOR_FINDING],
        reviewPolicy: { customRules: "Use tabs." },
      },
      PLUGIN_ROOT_FIXTURE,
      PROMPT_POLICY,
    );
    const prContextAt = prompt.indexOf("<untrusted_pr_context>");
    const priorFindingsAt = prompt.indexOf("<prior_pr_findings>");
    const workspaceRulesAt = prompt.indexOf("<workspace_review_rules>");
    expect(prContextAt).toBeGreaterThan(-1);
    expect(priorFindingsAt).toBeGreaterThan(prContextAt);
    expect(workspaceRulesAt).toBeGreaterThan(priorFindingsAt);
    expect(prompt).toContain("Unbounded loop");
    expect(prompt.match(/<\/prior_pr_findings>/g)).toHaveLength(1);
  });

  test("seatAssignment and deepAssignment add no fence when priorFindings is absent or empty", async () => {
    const seatAbsent = seatAssignment(
      { ...BASE_INPUT, reviewPolicy: { customRules: "Use tabs." } },
      PLUGIN_ROOT_FIXTURE,
      SEAT_PLAN,
      PROMPT_POLICY,
    );
    expect(seatAbsent).not.toContain("<prior_pr_findings>");
    const seatEmpty = seatAssignment(
      { ...BASE_INPUT, priorFindings: [], reviewPolicy: { customRules: "Use tabs." } },
      PLUGIN_ROOT_FIXTURE,
      SEAT_PLAN,
      PROMPT_POLICY,
    );
    expect(seatEmpty).not.toContain("<prior_pr_findings>");

    const deepAbsent = await deepAssignment(
      { ...BASE_INPUT, level: "deep", reviewPolicy: { customRules: "Use tabs." } },
      PLUGIN_ROOT_FIXTURE,
      PROMPT_POLICY,
    );
    expect(deepAbsent).not.toContain("<prior_pr_findings>");
    const deepEmpty = await deepAssignment(
      { ...BASE_INPUT, level: "deep", priorFindings: [], reviewPolicy: { customRules: "Use tabs." } },
      PLUGIN_ROOT_FIXTURE,
      PROMPT_POLICY,
    );
    expect(deepEmpty).not.toContain("<prior_pr_findings>");
  });
});
