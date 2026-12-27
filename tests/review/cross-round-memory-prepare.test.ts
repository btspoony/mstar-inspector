import { beforeEach, describe, expect, test } from "bun:test";

import "../helpers/cloudflare-workers-mock";

import { createTargetsStore } from "../../src/dashboard/targets-store";
import { createArtifactStore } from "../../src/store/artifact-store";
import { createFailureStore } from "../../src/store/failure-store";
import { deliveryKeyOf, reserveAttemptHandoff } from "../../src/store/review-route-store";
import { parseReviewInputManifest } from "../../src/store/review-input-manifest";
import { REDACTED } from "../../src/pipeline/redact";
import type { AttemptRef, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import type { D1Like } from "../../src/store/types";
import type { TestD1 } from "../store/helpers";
import { seedTarget } from "../store/helpers";
import { createConsumerHarness, makePayload } from "../helpers/consumer-harness";
import {
  SHA,
  TEST_APP_ID,
  TEST_OWNER,
  TEST_PR_NUMBER,
  TEST_REPO,
  createSeededTestD1,
  registerGitOpsCommands,
} from "../helpers/consumer-fixtures";

// why: the Workers mock must be installed before the pipeline module graph is
// evaluated; static imports of review-attempt would be hoisted ahead of it.
const { decodeWorkflowInput, prepareAttempt } = await import(
  "../../src/pipeline/review-attempt-execution"
);

const ATTEMPT_ID = "attempt-cross-round-memory-prepare-1";
const TEST_RUNNER_KEY = `${TEST_APP_ID}:${TEST_APP_ID}`;
const TOKEN = "exact-prepare-secret-value-7";
const NOW = "2026-01-01T00:00:00.000Z";

let h = createConsumerHarness();
beforeEach(() => {
  h = createConsumerHarness();
});

/** D1 has one writer; serialize batches so overlapping callers behave as in production. */
function singleWriter(db: TestD1): D1Like {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    prepare: (query) => db.prepare(query),
    batch: (statements) => {
      const run = tail.then(() => db.batch(statements));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

async function makeDeps(db: TestD1): Promise<ProcessDeps> {
  const deps: ProcessDeps = {
    env: await h.makeEnv({ DB: singleWriter(db) as never }),
    store: createArtifactStore(db as never),
    targets: createTargetsStore(db as never),
    failureStore: createFailureStore(db as never),
    appCommenters: new Map(),
    createAppCommenter: () => h.fakeCommenter,
    log: h.testLog,
    getSandbox: h.overrides.getSandbox,
    selectPrHead: async () => null,
    findIncrementBase: async () => null,
    attemptCapMs: 900_000,
    runnerConfigs: new Map(),
    checkSettlements: new Map(),
    credentials: new Map(),
  };
  deps.appCommenters.set(TEST_APP_ID, {
    commenter: h.fakeCommenter,
    fingerprint: "test-fingerprint",
    githubAppId: 424242,
  });
  deps.runnerConfigs.set(TEST_RUNNER_KEY, {
    appCfg: { keys: { opencode: ["sk-test"] }, modelChain: "opencode/deepseek-v4.1-flash" },
    modelOverrides: undefined,
    customProviders: undefined,
  });
  return deps;
}

function makeRef(payload: ReviewJobPayload): AttemptRef {
  return {
    attemptId: ATTEMPT_ID,
    payload,
    level: "default",
    roundStartedAt: Date.now(),
    budgetStartMs: Date.now(),
    deadlineMs: Date.now() + 900_000,
    githubAppId: 424242,
    usageWorkspaceId: "default",
    usageSource: "byok",
    checkBudgets: null,
    checkClaimSha: null,
    inflight: {
      key: {
        installation_id: 123,
        owner: TEST_OWNER,
        repo: TEST_REPO,
        pr_number: TEST_PR_NUMBER,
        workspace_id: "default",
      },
      attemptId: ATTEMPT_ID,
      ttlSeconds: 900,
    },
    attempts: 1,
  };
}

/** The stored input's exact text reassembled from the harness bucket. */
function storedInput(db: TestD1): string {
  const row = db.raw
    .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
    .get(ATTEMPT_ID) as { pointer: string | null } | null;
  const held = row?.pointer == null ? undefined : h.reviewInputBucket.objects.get(row.pointer);
  if (held === undefined) throw new Error("the attempt's input is not stored as an object");
  const text = new TextDecoder().decode(held.bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const manifest = parseReviewInputManifest(parsed);
  if (manifest === null) return text;
  const parts = manifest.chunks.map((chunk) => {
    const object = h.reviewInputBucket.objects.get(chunk.key);
    if (object === undefined) throw new Error(`the manifest chunk ${chunk.key} is missing`);
    return object.bytes;
  });
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const assembled = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    assembled.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(assembled);
}

function insertPublication(db: TestD1): void {
  // A prior round's publication on a different head: it satisfies the finding
  // FK without handing this head's prepare off at the publication journal gate.
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES ('pub-prepare', ?, 123, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(TEST_APP_ID, TEST_OWNER, TEST_REPO, TEST_PR_NUMBER, "b".repeat(40));
}

function insertFinding(
  db: TestD1,
  seed: { id: string; targetId: string; title: string; original?: Record<string, unknown> },
): void {
  const original = seed.original ?? {
    title: seed.title,
    body: "RAW-BODY-SENTINEL",
    filePath: "src/handler.ts",
    lineStart: 10,
    lineEnd: 14,
    mergeClass: "should-fix",
    category: "correctness",
    fingerprintHint: null,
  };
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 123, ?, ?, ?, ?, ?, 'pub-prepare', 'pub-prepare', ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(
      seed.id,
      TEST_APP_ID,
      TEST_OWNER,
      TEST_REPO,
      TEST_PR_NUMBER,
      `finding-${seed.id}`,
      JSON.stringify(original),
      SHA,
      SHA,
      seed.targetId,
    );
}

async function preparedSnapshot(db: TestD1, payload: ReviewJobPayload): Promise<unknown> {
  const deps = await makeDeps(db);
  const ref = makeRef(payload);
  await reserveAttemptHandoff(db as never, {
    deliveryKey: deliveryKeyOf(payload),
    attemptId: ref.attemptId,
    payload,
    nowMs: Date.now(),
    createdMs: Date.now(),
    enqueuedMs: 0,
    deadlineMs: ref.deadlineMs,
  });
  const step = await prepareAttempt(deps, ref);
  if (step.kind !== "prepared") {
    throw new Error(`prepare did not hand off: ${step.kind}`);
  }
  const decoded = decodeWorkflowInput(storedInput(db), {
    attemptId: ref.attemptId,
    payload,
    deadlineMs: ref.deadlineMs,
    reviewedHeadSha: SHA,
  });
  if (decoded === null) throw new Error("the admitted snapshot did not decode");
  return decoded.prepared;
}

describe("preparePhase priorFindings end-to-end", () => {
  test("admits the seeded prior finding with secrets redacted and tenant scope enforced", async () => {
    const db = await createSeededTestD1();
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)",
      )
      .run(NOW);
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_at, deleted_at) VALUES ('ws-deleted', 'ws-deleted', 'Deleted', ?, ?)",
      )
      .run(NOW, NOW);
    seedTarget(db, TEST_APP_ID, {
      id: "target-other-ws",
      workspaceId: "ws-other",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    seedTarget(db, TEST_APP_ID, {
      id: "target-deleted",
      workspaceId: "default",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = 'target-deleted'").run(NOW);
    seedTarget(db, TEST_APP_ID, {
      id: "target-deleted-ws",
      workspaceId: "ws-deleted",
      repoOwner: TEST_OWNER,
      repoName: TEST_REPO,
    });
    insertPublication(db);
    insertFinding(db, {
      id: "rf-seeded",
      targetId: `target-${TEST_APP_ID}`,
      title: `Leaks ${TOKEN} and ghp_ABCDEF1234567890abcdef1234567890`,
    });
    db.raw
      .prepare(
        `INSERT INTO finding_feedback
           (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
            signal, note, created_by, created_at, updated_by, updated_at)
         VALUES ('fb-seeded', 'default', ?, 'rf-seeded', ?, ?, ?, 'finding-rf-seeded',
                 'false_positive', ?, 'alice', ?, 'alice', ?)`,
      )
      .run(
        `target-${TEST_APP_ID}`,
        TEST_OWNER,
        TEST_REPO,
        TEST_PR_NUMBER,
        `Confirmed leak of ${TOKEN}`,
        NOW,
        NOW,
      );
    insertFinding(db, {
      id: "rf-other-ws",
      targetId: "target-other-ws",
      title: "OTHER-WORKSPACE-FINDING",
    });
    insertFinding(db, {
      id: "rf-deleted-target",
      targetId: "target-deleted",
      title: "DELETED-TARGET-FINDING",
    });
    insertFinding(db, {
      id: "rf-deleted-ws",
      targetId: "target-deleted-ws",
      title: "DELETED-WORKSPACE-FINDING",
    });

    const payload = makePayload();
    h.commenterState.token = TOKEN;
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const prepared = (await preparedSnapshot(db, payload)) as {
      priorFindings?: unknown;
    };

    expect(prepared.priorFindings).toEqual([
      {
        state: "open",
        title: `Leaks ${REDACTED} and ${REDACTED}`,
        filePath: "src/handler.ts",
        lineStart: 10,
        lineEnd: 14,
        mergeClass: "should-fix",
        category: "correctness",
        feedbackSignal: "false_positive",
        feedbackNote: `Confirmed leak of ${REDACTED}`,
      },
    ]);
    const serialized = JSON.stringify(prepared.priorFindings);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain("ghp_");
    expect(serialized).not.toContain("OTHER-WORKSPACE-FINDING");
    expect(serialized).not.toContain("DELETED-TARGET-FINDING");
    expect(serialized).not.toContain("DELETED-WORKSPACE-FINDING");
  });

  test("omits priorFindings from the admitted snapshot when the list is empty", async () => {
    const db = await createSeededTestD1();
    const payload = makePayload();
    h.commenterState.token = TOKEN;
    registerGitOpsCommands(h.sandbox, payload);
    h.sandbox.resolvedSha = SHA;
    const prepared = (await preparedSnapshot(db, payload)) as {
      priorFindings?: unknown;
    };

    expect(prepared.priorFindings).toBeUndefined();
    expect("priorFindings" in prepared).toBe(false);
  });
});
