import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import type { PriorFinding } from "../../packages/shared/src/prior-findings-wire";
import { validatePriorFindings } from "../../packages/shared/src/prior-findings-wire";
import { hydrateArtifact } from "../../packages/runner/src/runner";
import type { AttemptRef, PreparedAttempt } from "../../src/pipeline/review-attempt-execution";
import { REDACTED } from "../../src/pipeline/redact";
import type { ReviewSandbox } from "../../src/pipeline/sandbox";
import type { TestD1 } from "../store/helpers";
import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import {
  SHA,
  TEST_KEY,
  VALID_OUTPUT,
  createSeededTestD1,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";

// why: the Workers mock must be installed before the pipeline module graph is
// evaluated; static imports of review-attempt would be hoisted ahead of it.
const { claimReviewAttempt, launchReviewRunner, priorFindingsSnapshotField } = await import(
  "../../src/pipeline/review-attempt"
);
const { WORKFLOW_INPUT_VERSION, decodeWorkflowInput, inspectWorkflowInput } = await import(
  "../../src/pipeline/review-attempt-execution"
);

const HEAD = "a".repeat(40);
const PAYLOAD = {
  botRef: { appId: "app-1", botId: "bot-1" },
  targetId: "target-1",
  installation_id: 1,
  owner: "acme",
  repo: "widgets",
  pr_number: 7,
  head_sha: HEAD,
} as never;
const EXPECT = {
  attemptId: "attempt-1",
  payload: PAYLOAD,
  deadlineMs: 5000,
  reviewedHeadSha: HEAD,
};

function snapshotJson(preparedExtra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: WORKFLOW_INPUT_VERSION,
    ref: { attemptId: "attempt-1", payload: PAYLOAD, deadlineMs: 5000 },
    prepared: {
      headSha: HEAD,
      runnerDeadlineMs: 5000,
      diffText: "",
      targets: [],
      catalogExcluded: [],
      budgetExcluded: [],
      ...preparedExtra,
    },
  });
}

describe("priorFindings snapshot field — redaction and empty omission", () => {
  test("an empty or absent list omits the field and serializes byte-identically", () => {
    const baseline = {
      headSha: HEAD,
      runnerDeadlineMs: 5000,
      diffText: "",
      targets: [],
      catalogExcluded: [],
      budgetExcluded: [],
    } satisfies Partial<PreparedAttempt>;
    const emptyField = priorFindingsSnapshotField([], ["exact-secret-value"]);
    expect(Object.keys(emptyField)).toEqual([]);
    expect(priorFindingsSnapshotField(undefined, ["exact-secret-value"])).toEqual({});

    const withEmpty = { ...baseline, ...emptyField };
    expect("priorFindings" in withEmpty).toBe(false);
    expect(JSON.stringify(withEmpty)).toBe(JSON.stringify(baseline));

    const ref = { attemptId: "attempt-1", payload: PAYLOAD, deadlineMs: 5000 } as unknown as AttemptRef;
    const baseInspected = inspectWorkflowInput(ref, baseline as unknown as PreparedAttempt, 1_000_000);
    const emptyInspected = inspectWorkflowInput(
      ref,
      withEmpty as unknown as PreparedAttempt,
      1_000_000,
    );
    if (baseInspected.kind !== "ok" || emptyInspected.kind !== "ok") {
      throw new Error("the minimal prepared attempts must fit the snapshot limit");
    }
    expect(emptyInspected.json).toBe(baseInspected.json);
  });

  test("a populated list redacts secret-shaped and exact secret values in title, path, category, and note", () => {
    const exactSecret = "custom_exact_secret_value_42";
    const secretShaped = "ghp_ABCDEF1234567890abcdef1234567890";
    const findings: PriorFinding[] = [
      {
        state: "open",
        title: `token ${secretShaped} leaked`,
        filePath: `src/${exactSecret}/config.ts`,
        lineStart: 3,
        lineEnd: 5,
        mergeClass: "should-fix",
        category: `auth ${secretShaped}`,
        feedbackSignal: "false_positive",
        feedbackNote: `keep ${exactSecret} and ${secretShaped}`,
      },
    ];
    const field = priorFindingsSnapshotField(findings, [exactSecret]);
    expect(field.priorFindings).toBeDefined();
    expect(validatePriorFindings(field.priorFindings).ok).toBe(true);
    const finding = field.priorFindings![0]!;
    expect(finding.title).toContain(REDACTED);
    expect(finding.title).not.toContain(secretShaped);
    expect(finding.filePath).toContain(REDACTED);
    expect(finding.filePath).not.toContain(exactSecret);
    expect(finding.category).toContain(REDACTED);
    expect(finding.category).not.toContain(secretShaped);
    expect(finding.feedbackNote).toContain(REDACTED);
    expect(finding.feedbackNote).not.toContain(exactSecret);
    expect(finding.feedbackNote).not.toContain(secretShaped);
    expect(finding).toMatchObject({
      state: "open",
      lineStart: 3,
      lineEnd: 5,
      mergeClass: "should-fix",
      feedbackSignal: "false_positive",
    });
  });

  test("redaction that grows a title or note keeps the wire length caps", () => {
    const findings: PriorFinding[] = [
      {
        state: "dismissed",
        title: `${"a".repeat(198)}ghp_ABCDEF1234567890`,
        feedbackNote: `${"b".repeat(198)}ghp_ABCDEF1234567890`,
      },
    ];
    const finding = priorFindingsSnapshotField(findings, []).priorFindings![0]!;
    expect(finding.title.length).toBeLessThanOrEqual(200);
    expect(finding.feedbackNote!.length).toBeLessThanOrEqual(200);
    expect(validatePriorFindings([finding]).ok).toBe(true);
  });

  test("redaction that grows an emoji title and note keeps the UTF-16 wire caps and decodes", () => {
    const exactSecret = "token123";
    const mixed = `${"😀".repeat(40)}${exactSecret.repeat(15)}`;
    expect(mixed.length).toBe(200);
    const findings: PriorFinding[] = [{ state: "open", title: mixed, feedbackNote: mixed }];
    const field = priorFindingsSnapshotField(findings, [exactSecret]);
    expect(validatePriorFindings(field.priorFindings).ok).toBe(true);
    const finding = field.priorFindings![0]!;
    expect(finding.title.length).toBeLessThanOrEqual(200);
    expect(finding.feedbackNote!.length).toBeLessThanOrEqual(200);
    expect(finding.title).toContain(REDACTED);
    expect(finding.title).not.toContain(exactSecret);
    expect(finding.feedbackNote).toContain(REDACTED);
    expect(finding.feedbackNote).not.toContain(exactSecret);
    const decoded = decodeWorkflowInput(snapshotJson(field), EXPECT);
    expect(decoded).not.toBeNull();
    expect(decoded!.prepared.priorFindings).toEqual(field.priorFindings);
  });

  test("the UTF-16 title cap drops a high surrogate instead of splitting the pair", () => {
    const findings: PriorFinding[] = [{ state: "open", title: `a${"😀".repeat(150)}` }];
    const finding = priorFindingsSnapshotField(findings, []).priorFindings![0]!;
    expect(finding.title).toBe(`a${"😀".repeat(99)}`);
    expect(finding.title.length).toBe(199);
    expect(validatePriorFindings([finding]).ok).toBe(true);
    expect(decodeWorkflowInput(snapshotJson({ priorFindings: [finding] }), EXPECT)).not.toBeNull();
  });
});

describe("decodeWorkflowInput — optional priorFindings compatibility", () => {
  test("round-trips snapshots with and without priorFindings", () => {
    const legacy = decodeWorkflowInput(snapshotJson(), EXPECT);
    expect(legacy).not.toBeNull();
    expect(legacy!.prepared.priorFindings).toBeUndefined();
    expect("priorFindings" in legacy!.prepared).toBe(false);

    const findings: PriorFinding[] = [
      { state: "open", title: "Unbounded loop", filePath: "src/a.ts", lineStart: 1, lineEnd: 2 },
      {
        state: "dismissed",
        title: "Noisy style nit",
        category: "style",
        feedbackSignal: "noisy_style",
        feedbackNote: "team convention",
      },
    ];
    const field = priorFindingsSnapshotField(findings, []);
    const decoded = decodeWorkflowInput(snapshotJson(field), EXPECT);
    expect(decoded).not.toBeNull();
    expect(decoded!.prepared.priorFindings).toEqual(findings);
  });

  test("refuses malformed priorFindings snapshots", () => {
    const invalid: unknown[] = [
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
      expect(decodeWorkflowInput(snapshotJson({ priorFindings }), EXPECT)).toBeNull();
    }
  });
});

describe("legacy runner input JSON — priorFindings only when present", () => {
  const ATTEMPT_ID = "attempt-pipeline-1";
  let h = createConsumerHarness();
  beforeEach(() => {
    h = createConsumerHarness();
  });

  function runnerInput(
    sandbox: ReviewSandbox,
    db: TestD1,
    priorFindings?: PriorFinding[],
    secretValues: string[] = [],
  ) {
    const now = Date.now();
    return {
      deps: { log: h.testLog, env: { DB: db, DASHBOARD_ENCRYPTION_KEY: TEST_KEY } },
      sandbox,
      token: "ghs_sandbox_read",
      level: "default" as const,
      appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4.1-flash" },
      fields: {},
      modelOverrides: undefined,
      customProviders: undefined,
      runnerAnchor: {
        kind: "allocated" as const,
        requestedBudgetMs: 600_000,
        effectiveBudgetMs: 600_000,
        execDeadlineMs: now + 600_000,
        limitedBy: "tier-ceiling" as const,
      },
      progress: {
        failureStage: "pipeline" as const,
        secretValues,
        runnerStartedAt: undefined,
        runnerReturned: false,
      },
      attemptId: ATTEMPT_ID,
      deadlineMs: now + 600_000,
      headSha: SHA,
      reconFacts: [] as string[],
      recheckInput: undefined,
      recheckAssignmentMaxBytes: undefined,
      prContext: undefined,
      ...(priorFindings === undefined ? {} : { priorFindings }),
      observedChangedLines: null,
    };
  }

  async function writtenInput(
    priorFindings?: PriorFinding[],
    secretValues: string[] = [],
  ): Promise<Record<string, unknown>> {
    const db = await createSeededTestD1();
    await claimReviewAttempt(db as never, ATTEMPT_ID, Date.now(), null);
    registerGitOpsCommands(h.sandbox, makePayload());
    h.sandbox.runnerStdout = JSON.stringify(VALID_OUTPUT);
    const sandbox = h.fakeSandbox as unknown as ReviewSandbox;
    const launch = await launchReviewRunner(runnerInput(sandbox, db, priorFindings, secretValues));
    expect(launch).toMatchObject({ kind: "launched" });
    return JSON.parse(h.sandbox.writtenInputJson ?? "{}") as Record<string, unknown>;
  }

  test("omits priorFindings when absent", async () => {
    const input = await writtenInput();
    expect("priorFindings" in input).toBe(false);
  });

  test("carries priorFindings when present", async () => {
    const findings: PriorFinding[] = [
      { state: "open", title: "Unbounded loop", filePath: "src/a.ts", lineStart: 10, lineEnd: 20 },
    ];
    const input = await writtenInput(findings);
    expect(input.priorFindings).toEqual(findings);
  });

  test("omits priorFindings when the list is empty", async () => {
    const input = await writtenInput([]);
    expect("priorFindings" in input).toBe(false);
  });

  test("redacts secrets and caps long free text before serializing", async () => {
    const exactSecret = "custom_exact_secret_value_42";
    const secretShaped = "ghp_ABCDEF1234567890abcdef1234567890";
    const longTitle = "abcdefghij".repeat(25);
    const longNote = "klmnopqrst".repeat(25);
    const findings: PriorFinding[] = [
      {
        state: "open",
        title: `title ${secretShaped}`,
        filePath: `src/${exactSecret}/a.ts`,
        lineStart: 10,
        lineEnd: 20,
        category: `auth ${secretShaped}`,
        feedbackNote: `note ${exactSecret}`,
      },
      {
        state: "open",
        title: longTitle,
        filePath: "src/b.ts",
        lineStart: 1,
        lineEnd: 2,
        feedbackNote: longNote,
      },
    ];
    const input = await writtenInput(findings, [exactSecret]);
    const serialized = JSON.stringify(input);
    expect(serialized).not.toContain(exactSecret);
    expect(serialized).not.toContain(secretShaped);
    const priorFindings = input.priorFindings as PriorFinding[];
    expect(validatePriorFindings(priorFindings).ok).toBe(true);
    const [redacted, long] = priorFindings;
    expect(redacted!.title).toContain(REDACTED);
    expect(redacted!.feedbackNote).toContain(REDACTED);
    expect(redacted!.filePath).toContain(REDACTED);
    expect(redacted!.category).toContain(REDACTED);
    expect(redacted).toMatchObject({ state: "open", lineStart: 10, lineEnd: 20 });
    expect(long!.title.length).toBe(200);
    expect(long!.title).toBe(longTitle.slice(0, 200));
    expect(long!.feedbackNote!.length).toBe(200);
    expect(long!.feedbackNote).toBe(longNote.slice(0, 200));
  });
});

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Fixture = {
  descriptor: Record<string, unknown>;
  manifest: Record<string, unknown>;
  chunks: Map<string, Uint8Array<ArrayBuffer>>;
  manifestUrl: string;
  chunkUrls: Map<string, string>;
};

async function artifactFixture(preparedExtra: Record<string, unknown> = {}): Promise<Fixture> {
  const snapshot = {
    version: 1,
    ref: { attemptId: "attempt-runner-1" },
    prepared: { headSha: HEAD, ...preparedExtra },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const digest = await sha256(bytes);
  const key = `review-input-chunks/${digest}`;
  const chunkUrl = `https://signed.example/${key}`;
  const manifest = {
    version: 1,
    attemptId: "attempt-runner-1",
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
        attemptId: "attempt-runner-1",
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

function mockArtifactFetch(f: Fixture): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === f.manifestUrl) return new Response(JSON.stringify(f.manifest));
    for (const [key, signed] of f.chunkUrls.entries()) {
      if (signed === url) return new Response(f.chunks.get(key)!);
    }
    return new Response("missing", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("artifact descriptor identity and legacy snapshot hydration", () => {
  test("hydrates a legacy snapshot without priorFindings", async () => {
    const f = await artifactFixture();
    mockArtifactFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
    await hydrateArtifact(input as never);
    expect("priorFindings" in input).toBe(false);
  });
});
