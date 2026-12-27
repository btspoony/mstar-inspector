import { describe, expect, test } from "bun:test";
import {
  CUSTOM_RULES_MAX_CHARS,
  DEFAULT_REVIEW_RULES,
  PATH_IGNORE_GLOB_MAX_CHARS,
  PATH_IGNORE_GLOBS_MAX,
} from "../../packages/shared/src/review-rules";
import {
  deleteFindingFeedback,
  listFeedbackPromotionCandidates,
  listPullRequestFindingFeedback,
  promoteFindingFeedbackToRule,
  recordFindingFeedback,
  type FindingFeedbackRow,
  type PromoteFindingFeedbackResult,
  type RecordFindingFeedbackResult,
} from "../../src/store/finding-feedback";
import {
  readTargetReviewRules,
  readWorkspaceReviewRules,
  setWorkspaceReviewRules,
} from "../../src/store/review-rules-policy";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "./helpers";

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const SHA = "a".repeat(40);
const RULES_OPTIONS = { updatedBy: "owner", now: NOW };

type OriginalSeed = {
  title?: string;
  filePath?: string | null;
  mergeClass?: string | null;
  category?: string | null;
};

function seedFeedbackFixture() {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)",
    )
    .run(NOW);
  seedBot(db, "app-fb", 9601, { workspaceId: "default" });
  const targetId = seedTarget(db, "app-fb", {
    id: "target-fb",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "widgets",
  });
  const secondTargetId = seedTarget(db, "app-fb", {
    id: "target-fb-2",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "gadgets",
  });
  seedBot(db, "app-other", 9602, { workspaceId: "ws-other" });
  const otherTargetId = seedTarget(db, "app-other", {
    id: "target-fb-other",
    workspaceId: "ws-other",
    repoOwner: "other",
    repoName: "repo",
  });
  insertPublication(db, "pub-fb", "app-fb", "acme", "widgets", 42);
  insertPublication(db, "pub-other", "app-other", "other", "repo", 7);
  insertReview(db, {
    id: "review-fb",
    appId: "app-fb",
    targetId,
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
  });
  insertReview(db, {
    id: "review-fb-2",
    appId: "app-fb",
    targetId: secondTargetId,
    owner: "acme",
    repo: "gadgets",
    prNumber: 43,
  });
  insertReview(db, {
    id: "review-other",
    appId: "app-other",
    targetId: otherTargetId,
    owner: "other",
    repo: "repo",
    prNumber: 7,
  });
  return { db, targetId, secondTargetId, otherTargetId };
}

function insertPublication(
  db: TestD1,
  id: string,
  appId: string,
  owner: string,
  repo: string,
  prNumber: number,
): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, ?, 123, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(id, appId, owner, repo, prNumber, SHA);
}

function insertReview(
  db: TestD1,
  input: {
    id: string;
    appId: string;
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, verdict, app_id, bot_id, target_id)
       VALUES (?, 123, ?, ?, ?, ?, 'ship it', ?, ?, ?)`,
    )
    .run(
      input.id,
      input.owner,
      input.repo,
      input.prNumber,
      `${input.id}-sha`.padEnd(40, "0").slice(0, 40),
      input.appId,
      input.appId,
      input.targetId,
    );
}

function addFinding(
  db: TestD1,
  input: {
    id: string;
    findingId?: string;
    appId?: string;
    targetId?: string;
    publicationId?: string;
    owner?: string;
    repo?: string;
    prNumber?: number;
    original?: OriginalSeed;
  },
): string {
  const originalSeed = input.original ?? {};
  const original = {
    title: originalSeed.title ?? "Finding",
    body: "Body",
    filePath: originalSeed.filePath === undefined ? null : originalSeed.filePath,
    lineStart: 1,
    lineEnd: 2,
    mergeClass: originalSeed.mergeClass === undefined ? "should-fix" : originalSeed.mergeClass,
    category: originalSeed.category === undefined ? "logic" : originalSeed.category,
    fingerprintHint: null,
  };
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 123, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(
      input.id,
      input.appId ?? "app-fb",
      input.owner ?? "acme",
      input.repo ?? "widgets",
      input.prNumber ?? 42,
      input.findingId ?? `finding-${input.id}`,
      JSON.stringify(original),
      input.publicationId ?? "pub-fb",
      input.publicationId ?? "pub-fb",
      SHA,
      SHA,
      input.targetId ?? "target-fb",
    );
  return input.id;
}

function addOtherFinding(db: TestD1, id: string, original?: OriginalSeed): string {
  return addFinding(db, {
    id,
    appId: "app-other",
    targetId: "target-fb-other",
    publicationId: "pub-other",
    owner: "other",
    repo: "repo",
    prNumber: 7,
    original,
  });
}

function record(
  db: TestD1,
  id: string,
  reviewFindingId: string,
  signal: string,
  opts: { workspaceId?: string; note?: string | null; actor?: string; now?: string } = {},
) {
  return recordFindingFeedback(db, {
    id,
    workspaceId: opts.workspaceId ?? "default",
    reviewFindingId,
    signal,
    note: opts.note,
    actor: opts.actor ?? "alice",
    now: opts.now ?? NOW,
  });
}

function expectFeedbackOk(result: RecordFindingFeedbackResult): FindingFeedbackRow {
  if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
  return result.feedback;
}

type OkPromotion = Extract<PromoteFindingFeedbackResult, { kind: "ok" }>;

function expectPromotionOk(result: PromoteFindingFeedbackResult): OkPromotion {
  if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
  return result;
}

function promote(
  db: TestD1,
  input: {
    workspaceId?: string;
    targetId?: string;
    scope: string;
    kind: string;
    value: string;
    feedbackIds: string[];
    updatedBy?: string;
    now?: string;
  },
) {
  return promoteFindingFeedbackToRule(db, {
    workspaceId: input.workspaceId ?? "default",
    targetId: input.targetId,
    scope: input.scope,
    kind: input.kind,
    value: input.value,
    feedbackIds: input.feedbackIds,
    updatedBy: input.updatedBy ?? "alice",
    now: input.now ?? NOW,
  });
}

describe("finding feedback store", () => {
  test("records feedback with a live-target workspace check and snapshots OriginalFinding fields", async () => {
    const { db, targetId } = seedFeedbackFixture();
    addFinding(db, {
      id: "rf-1",
      findingId: "f-1",
      original: { category: " Logic ", filePath: " src/app.ts ", mergeClass: "should-fix" },
    });

    const result = await record(db, "fb-1", "rf-1", "false_positive", {
      note: "  wrong here  ",
    });
    expect(result).toEqual({
      kind: "ok",
      feedback: {
        id: "fb-1",
        workspaceId: "default",
        targetId,
        reviewFindingId: "rf-1",
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        findingId: "f-1",
        signal: "false_positive",
        note: "wrong here",
        category: "logic",
        filePath: "src/app.ts",
        mergeClass: "should-fix",
        createdBy: "alice",
        createdAt: NOW,
        updatedBy: "alice",
        updatedAt: NOW,
        promotedAt: null,
        promotedKind: null,
        promotedValue: null,
        promotedScope: null,
      },
    });

    addFinding(db, {
      id: "rf-2",
      original: { category: "   ", filePath: " ", mergeClass: "unknown" },
    });
    const normalized = expectFeedbackOk(
      await record(db, "fb-2", "rf-2", "helpful", { note: "   " }),
    );
    expect(normalized.note).toBeNull();
    expect(normalized.category).toBeNull();
    expect(normalized.filePath).toBeNull();
    expect(normalized.mergeClass).toBeNull();
  });

  test("rejects invalid signals and over-long notes without writing", async () => {
    const { db } = seedFeedbackFixture();
    addFinding(db, { id: "rf-1" });

    const invalidSignal = await record(db, "fb-1", "rf-1", "bogus");
    expect(invalidSignal).toMatchObject({ kind: "invalid", error: expect.any(String) });

    const tooLong = await record(db, "fb-2", "rf-1", "helpful", {
      note: "x".repeat(501),
    });
    expect(tooLong).toMatchObject({ kind: "invalid", error: expect.any(String) });
    expect(db.raw.query("SELECT count(*) AS n FROM finding_feedback").get()).toEqual({ n: 0 });

    const atLimit = expectFeedbackOk(
      await record(db, "fb-3", "rf-1", "helpful", {
        note: ` ${"x".repeat(500)} `,
      }),
    );
    expect(atLimit.note).toBe("x".repeat(500));

    const overTrimmed = await record(db, "fb-4", "rf-1", "false_positive", {
      note: "y".repeat(501),
    });
    expect(overTrimmed.kind).toBe("invalid");
    const stored = expectFeedbackOk(await record(db, "fb-4", "rf-1", "helpful", { note: "ok" }));
    expect(stored.id).toBe("fb-3");
    expect(stored.signal).toBe("helpful");
    expect(stored.note).toBe("ok");
  });

  test("returns not_found for foreign workspace, soft-deleted target, soft-deleted workspace, or missing finding", async () => {
    const { db, targetId } = seedFeedbackFixture();
    addFinding(db, { id: "rf-1" });
    addOtherFinding(db, "rf-other");

    expect((await record(db, "fb-1", "rf-1", "helpful", { workspaceId: "ws-other" })).kind).toBe(
      "not_found",
    );
    expect((await record(db, "fb-2", "rf-other", "helpful")).kind).toBe("not_found");
    expect((await record(db, "fb-3", "rf-missing", "helpful")).kind).toBe("not_found");

    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = ?").run(NOW, targetId);
    expect((await record(db, "fb-4", "rf-1", "helpful")).kind).toBe("not_found");
    db.raw.prepare("UPDATE review_targets SET deleted_at = NULL WHERE id = ?").run(targetId);

    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);
    expect((await record(db, "fb-5", "rf-1", "helpful")).kind).toBe("not_found");
    expect(db.raw.query("SELECT count(*) AS n FROM finding_feedback").get()).toEqual({ n: 0 });
  });

  test("upserts by (workspace_id, review_finding_id) preserving id, created_by, and created_at", async () => {
    const { db } = seedFeedbackFixture();
    addFinding(db, {
      id: "rf-1",
      original: { category: "logic", filePath: "src/a.ts", mergeClass: "must-fix" },
    });

    expectFeedbackOk(
      await record(db, "fb-first", "rf-1", "helpful", {
        note: " first ",
        actor: "alice",
        now: NOW,
      }),
    );
    const updated = expectFeedbackOk(
      await record(db, "fb-second", "rf-1", "false_positive", {
        note: " second ",
        actor: "bob",
        now: LATER,
      }),
    );
    expect(updated).toMatchObject({
      id: "fb-first",
      signal: "false_positive",
      note: "second",
      category: "logic",
      filePath: "src/a.ts",
      mergeClass: "must-fix",
      createdBy: "alice",
      createdAt: NOW,
      updatedBy: "bob",
      updatedAt: LATER,
    });
    expect(db.raw.query("SELECT count(*) AS n FROM finding_feedback").get()).toEqual({ n: 1 });

    const emptied = expectFeedbackOk(
      await record(db, "fb-third", "rf-1", "intentional", {
        note: "",
        actor: "carol",
        now: "2026-01-03T00:00:00.000Z",
      }),
    );
    expect(emptied.id).toBe("fb-first");
    expect(emptied.note).toBeNull();
    expect(emptied.updatedBy).toBe("carol");
  });

  test("deletes workspace-scoped feedback only", async () => {
    const { db } = seedFeedbackFixture();
    addFinding(db, { id: "rf-1" });
    addOtherFinding(db, "rf-other");
    expectFeedbackOk(await record(db, "fb-1", "rf-1", "helpful"));
    expectFeedbackOk(
      await record(db, "fb-other", "rf-other", "helpful", { workspaceId: "ws-other" }),
    );

    expect(
      await deleteFindingFeedback(db, { workspaceId: "default", reviewFindingId: "rf-other" }),
    ).toEqual({ deleted: false });
    expect(
      await deleteFindingFeedback(db, { workspaceId: "ws-other", reviewFindingId: "rf-1" }),
    ).toEqual({ deleted: false });
    expect(db.raw.query("SELECT count(*) AS n FROM finding_feedback").get()).toEqual({ n: 2 });

    expect(
      await deleteFindingFeedback(db, { workspaceId: "default", reviewFindingId: "rf-1" }),
    ).toEqual({ deleted: true });
    expect(
      db.raw.query("SELECT id FROM finding_feedback ORDER BY id").all(),
    ).toEqual([{ id: "fb-other" }]);
    expect(
      await deleteFindingFeedback(db, { workspaceId: "default", reviewFindingId: "rf-1" }),
    ).toEqual({ deleted: false });
  });

  test("lists PR feedback ordered by created_at then id, scoped to workspace and optional target", async () => {
    const { db, targetId, secondTargetId } = seedFeedbackFixture();
    addFinding(db, { id: "rf-a", findingId: "f-a" });
    addFinding(db, { id: "rf-b", findingId: "f-b" });
    addFinding(db, { id: "rf-c", findingId: "f-c" });
    addFinding(db, {
      id: "rf-t2",
      findingId: "f-t2",
      targetId: secondTargetId,
      repo: "widgets",
      prNumber: 42,
      publicationId: "pub-fb",
    });
    addOtherFinding(db, "rf-other");

    expectFeedbackOk(await record(db, "fb-c", "rf-a", "helpful", { now: LATER }));
    expectFeedbackOk(await record(db, "fb-a", "rf-b", "helpful", { now: NOW }));
    expectFeedbackOk(await record(db, "fb-b", "rf-c", "helpful", { now: NOW }));
    expectFeedbackOk(await record(db, "fb-t2", "rf-t2", "helpful", { now: NOW }));
    expectFeedbackOk(
      await record(db, "fb-other", "rf-other", "helpful", { workspaceId: "ws-other", now: NOW }),
    );

    const prRows = await listPullRequestFindingFeedback(db, {
      workspaceId: "default",
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    expect(prRows.map((row) => row.id)).toEqual(["fb-a", "fb-b", "fb-t2", "fb-c"]);
    expect(prRows[0]).toEqual({
      id: "fb-a",
      workspaceId: "default",
      targetId,
      reviewFindingId: "rf-b",
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
      findingId: "f-b",
      signal: "helpful",
      note: null,
      category: "logic",
      filePath: null,
      mergeClass: "should-fix",
      createdBy: "alice",
      createdAt: NOW,
      updatedBy: "alice",
      updatedAt: NOW,
      promotedAt: null,
      promotedKind: null,
      promotedValue: null,
      promotedScope: null,
    });

    const firstTargetRows = await listPullRequestFindingFeedback(db, {
      workspaceId: "default",
      targetId,
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    expect(firstTargetRows.map((row) => row.id)).toEqual(["fb-a", "fb-b", "fb-c"]);
    const secondTargetRows = await listPullRequestFindingFeedback(db, {
      workspaceId: "default",
      targetId: secondTargetId,
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
    });
    expect(secondTargetRows.map((row) => row.id)).toEqual(["fb-t2"]);
    expect(
      (
        await listPullRequestFindingFeedback(db, {
          workspaceId: "default",
          owner: "acme",
          repo: "widgets",
          prNumber: 999,
        })
      ).length,
    ).toBe(0);
    expect(
      (
        await listPullRequestFindingFeedback(db, {
          workspaceId: "ws-other",
          owner: "other",
          repo: "repo",
          prNumber: 7,
        })
      ).map((row) => row.id),
    ).toEqual(["fb-other"]);
  });

  test("groups unpromoted negative feedback into deterministic path-ignore and custom-rule candidates", async () => {
    const { db } = seedFeedbackFixture();
    const rows: Array<{
      id: string;
      findingId: string;
      signal: string;
      note?: string;
      original: OriginalSeed;
    }> = [
      {
        id: "fb-1",
        findingId: "rf-1",
        signal: "false_positive",
        note: "  note z  ",
        original: { category: "logic", mergeClass: "should-fix", filePath: "src/a.ts" },
      },
      {
        id: "fb-2",
        findingId: "rf-2",
        signal: "noisy_style",
        note: "note a",
        original: { category: "logic", mergeClass: "should-fix", filePath: "src/a.ts" },
      },
      {
        id: "fb-3",
        findingId: "rf-3",
        signal: "false_positive",
        note: "note a",
        original: { category: "logic", mergeClass: null, filePath: "src/b.ts" },
      },
      {
        id: "fb-4",
        findingId: "rf-4",
        signal: "intentional",
        note: "note m",
        original: { category: "logic", mergeClass: null, filePath: "src/b.ts" },
      },
      {
        id: "fb-5",
        findingId: "rf-5",
        signal: "false_positive",
        note: "",
        original: { category: "style", mergeClass: "nit", filePath: "src/c.ts" },
      },
      {
        id: "fb-6",
        findingId: "rf-6",
        signal: "helpful",
        note: "ignored helpful",
        original: { category: "logic", mergeClass: "should-fix", filePath: "src/a.ts" },
      },
      {
        id: "fb-7",
        findingId: "rf-7",
        signal: "false_positive",
        note: "already promoted",
        original: { category: "promoted", mergeClass: "must-fix", filePath: "src/promoted.ts" },
      },
      {
        id: "fb-8",
        findingId: "rf-8",
        signal: "intentional",
        note: "note a",
        original: { category: "logic", mergeClass: "should-fix", filePath: null },
      },
      {
        id: "fb-9",
        findingId: "rf-9",
        signal: "noisy_style",
        note: "   ",
        original: { category: "logic", mergeClass: "should-fix", filePath: "" },
      },
    ];
    for (const row of rows) {
      addFinding(db, { id: row.findingId, original: row.original });
      expectFeedbackOk(await record(db, row.id, row.findingId, row.signal, { note: row.note }));
    }
    db.raw
      .prepare(
        `UPDATE finding_feedback
            SET promoted_at = ?, promoted_kind = 'custom_rule', promoted_value = 'x',
                promoted_scope = 'workspace'
          WHERE id = 'fb-7'`,
      )
      .run(NOW);

    expect(await listFeedbackPromotionCandidates(db, { workspaceId: "default" })).toEqual({
      pathIgnore: [
        {
          kind: "path_ignore",
          key: "src/a.ts",
          filePath: "src/a.ts",
          count: 2,
          feedbackIds: ["fb-1", "fb-2"],
          signals: ["false_positive", "noisy_style"],
        },
        {
          kind: "path_ignore",
          key: "src/b.ts",
          filePath: "src/b.ts",
          count: 2,
          feedbackIds: ["fb-3", "fb-4"],
          signals: ["false_positive", "intentional"],
        },
        {
          kind: "path_ignore",
          key: "src/c.ts",
          filePath: "src/c.ts",
          count: 1,
          feedbackIds: ["fb-5"],
          signals: ["false_positive"],
        },
      ],
      customRule: [
        {
          kind: "custom_rule",
          key: "logic|should-fix",
          category: "logic",
          mergeClass: "should-fix",
          count: 4,
          feedbackIds: ["fb-1", "fb-2", "fb-8", "fb-9"],
          sampleNotes: ["note a", "note z"],
          draftRuleText:
            'Stop flagging "logic" findings of merge class should-fix unless they introduce a concrete defect.',
        },
        {
          kind: "custom_rule",
          key: "logic|any",
          category: "logic",
          mergeClass: null,
          count: 2,
          feedbackIds: ["fb-3", "fb-4"],
          sampleNotes: ["note a", "note m"],
          draftRuleText:
            'Stop flagging "logic" findings unless they introduce a concrete defect.',
        },
        {
          kind: "custom_rule",
          key: "style|nit",
          category: "style",
          mergeClass: "nit",
          count: 1,
          feedbackIds: ["fb-5"],
          sampleNotes: [],
          draftRuleText:
            'Stop flagging "style" findings of merge class nit unless they introduce a concrete defect.',
        },
      ],
    });
  });

  test("filters promotion candidates by workspace and target when provided", async () => {
    const { db, targetId, secondTargetId } = seedFeedbackFixture();
    addFinding(db, {
      id: "rf-default",
      original: { category: "logic", mergeClass: "should-fix", filePath: "src/default.ts" },
    });
    addFinding(db, {
      id: "rf-t2",
      targetId: secondTargetId,
      original: { category: "t2", mergeClass: "may-fix", filePath: "src/t2.ts" },
    });
    addOtherFinding(db, "rf-other", {
      category: "other",
      mergeClass: "nit",
      filePath: "src/other.ts",
    });
    expectFeedbackOk(await record(db, "fb-default", "rf-default", "false_positive"));
    expectFeedbackOk(await record(db, "fb-t2", "rf-t2", "false_positive"));
    expectFeedbackOk(
      await record(db, "fb-other", "rf-other", "false_positive", { workspaceId: "ws-other" }),
    );

    const all = await listFeedbackPromotionCandidates(db, { workspaceId: "default" });
    expect(all.pathIgnore.map((entry) => entry.key)).toEqual(["src/default.ts", "src/t2.ts"]);
    expect(all.customRule.map((entry) => entry.key)).toEqual(["logic|should-fix", "t2|may-fix"]);

    const firstTarget = await listFeedbackPromotionCandidates(db, {
      workspaceId: "default",
      targetId,
    });
    expect(firstTarget.pathIgnore.map((entry) => entry.key)).toEqual(["src/default.ts"]);
    expect(firstTarget.customRule.map((entry) => entry.key)).toEqual(["logic|should-fix"]);

    const secondTarget = await listFeedbackPromotionCandidates(db, {
      workspaceId: "default",
      targetId: secondTargetId,
    });
    expect(secondTarget.pathIgnore.map((entry) => entry.key)).toEqual(["src/t2.ts"]);
    expect(secondTarget.customRule.map((entry) => entry.key)).toEqual(["t2|may-fix"]);

    const other = await listFeedbackPromotionCandidates(db, { workspaceId: "ws-other" });
    expect(other.pathIgnore.map((entry) => entry.key)).toEqual(["src/other.ts"]);
    expect(other.customRule.map((entry) => entry.key)).toEqual(["other|nit"]);
  });

  test("clamps the candidate limit to 1..50", async () => {
    const { db } = seedFeedbackFixture();
    for (let index = 0; index < 52; index += 1) {
      const n = String(index).padStart(2, "0");
      addFinding(db, {
        id: `rf-${n}`,
        original: { category: `cat-${n}`, mergeClass: null, filePath: `src/f-${n}.ts` },
      });
      expectFeedbackOk(await record(db, `fb-${n}`, `rf-${n}`, "false_positive"));
    }

    const defaulted = await listFeedbackPromotionCandidates(db, { workspaceId: "default" });
    expect(defaulted.customRule).toHaveLength(20);
    expect(defaulted.customRule[0]?.key).toBe("cat-00|any");
    expect(defaulted.customRule[19]?.key).toBe("cat-19|any");
    expect(defaulted.pathIgnore).toHaveLength(20);

    const capped = await listFeedbackPromotionCandidates(db, {
      workspaceId: "default",
      limit: 100,
    });
    expect(capped.customRule).toHaveLength(50);
    expect(capped.customRule[49]?.key).toBe("cat-49|any");
    expect(capped.pathIgnore).toHaveLength(50);
    expect(capped.pathIgnore[49]?.key).toBe("src/f-49.ts");

    const single = await listFeedbackPromotionCandidates(db, {
      workspaceId: "default",
      limit: 0,
    });
    expect(single.customRule).toHaveLength(1);
    expect(single.customRule[0]?.key).toBe("cat-00|any");
    expect(single.pathIgnore).toHaveLength(1);

    const negative = await listFeedbackPromotionCandidates(db, {
      workspaceId: "default",
      limit: -5,
    });
    expect(negative.customRule).toHaveLength(1);
    expect(negative.pathIgnore).toHaveLength(1);
  });

  test("promotes custom rules to workspace scope, appends, dedupes case-insensitively, and enforces the character cap", async () => {
    const { db } = seedFeedbackFixture();
    for (let index = 1; index <= 5; index += 1) {
      addFinding(db, { id: `rf-${index}` });
      expectFeedbackOk(await record(db, `fb-${index}`, `rf-${index}`, "false_positive"));
    }

    const first = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "  Always check SQL.  ",
        feedbackIds: ["fb-1"],
      }),
    );
    expect(first).toEqual({
      kind: "ok",
      value: "Always check SQL.",
      feedbackUpdated: 1,
      rules: {
        customRules: "Always check SQL.",
        pathIgnoreGlobs: [],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(first.rules);
    expect(
      db.raw
        .query(
          `SELECT promoted_at, promoted_kind, promoted_value, promoted_scope, updated_by, updated_at
             FROM finding_feedback WHERE id = 'fb-1'`,
        )
        .get(),
    ).toEqual({
      promoted_at: NOW,
      promoted_kind: "custom_rule",
      promoted_value: "Always check SQL.",
      promoted_scope: "workspace",
      updated_by: "alice",
      updated_at: NOW,
    });

    const appended = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "Check X.",
        feedbackIds: ["fb-2"],
        updatedBy: "bob",
        now: LATER,
      }),
    );
    expect(appended.value).toBe("Check X.");
    expect(appended.feedbackUpdated).toBe(1);
    expect(appended.rules.customRules).toBe("Always check SQL.\nCheck X.");

    const deduped = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "  always check sql.  ",
        feedbackIds: ["fb-3"],
      }),
    );
    expect(deduped.value).toBe("always check sql.");
    expect(deduped.feedbackUpdated).toBe(1);
    expect(deduped.rules.customRules).toBe("Always check SQL.\nCheck X.");
    expect(
      db.raw.query("SELECT promoted_value FROM finding_feedback WHERE id = 'fb-3'").get(),
    ).toEqual({ promoted_value: "always check sql." });

    const empty = await promote(db, {
      scope: "workspace",
      kind: "custom_rule",
      value: "   ",
      feedbackIds: ["fb-4"],
    });
    expect(empty).toMatchObject({ kind: "invalid", error: expect.any(String) });
    expect(
      db.raw.query("SELECT promoted_at FROM finding_feedback WHERE id = 'fb-4'").get(),
    ).toEqual({ promoted_at: null });

    const noRows = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "No rows.",
        feedbackIds: [],
      }),
    );
    expect(noRows.feedbackUpdated).toBe(0);
    expect(noRows.rules.customRules).toBe("Always check SQL.\nCheck X.\nNo rows.");

    await setWorkspaceReviewRules(
      db,
      "default",
      { customRules: "a".repeat(CUSTOM_RULES_MAX_CHARS - 100) },
      RULES_OPTIONS,
    );
    const overCap = await promote(db, {
      scope: "workspace",
      kind: "custom_rule",
      value: "b".repeat(101),
      feedbackIds: ["fb-4"],
    });
    expect(overCap).toMatchObject({ kind: "invalid", error: expect.any(String) });
    expect(
      db.raw.query("SELECT promoted_at FROM finding_feedback WHERE id = 'fb-4'").get(),
    ).toEqual({ promoted_at: null });
    expect((await readWorkspaceReviewRules(db, "default")).customRules).toHaveLength(
      CUSTOM_RULES_MAX_CHARS - 100,
    );

    const atCap = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "b".repeat(99),
        feedbackIds: ["fb-4"],
      }),
    );
    expect(atCap.rules.customRules).toHaveLength(CUSTOM_RULES_MAX_CHARS);
    expect(atCap.feedbackUpdated).toBe(1);

    const pastCap = await promote(db, {
      scope: "workspace",
      kind: "custom_rule",
      value: "c",
      feedbackIds: ["fb-5"],
    });
    expect(pastCap).toMatchObject({ kind: "invalid", error: expect.any(String) });
    expect(
      db.raw.query("SELECT promoted_at FROM finding_feedback WHERE id = 'fb-5'").get(),
    ).toEqual({ promoted_at: null });

    const duplicateAtCap = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "A".repeat(CUSTOM_RULES_MAX_CHARS - 100),
        feedbackIds: ["fb-5"],
      }),
    );
    expect(duplicateAtCap.rules.customRules).toHaveLength(CUSTOM_RULES_MAX_CHARS);
    expect(duplicateAtCap.feedbackUpdated).toBe(1);
  });

  test("promotes path-ignore globs with normalization, dedupe, and the 200-char / 50-glob caps", async () => {
    const { db } = seedFeedbackFixture();
    for (let index = 1; index <= 5; index += 1) {
      addFinding(db, { id: `rf-${index}` });
      expectFeedbackOk(await record(db, `fb-${index}`, `rf-${index}`, "noisy_style"));
    }

    const first = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "path_ignore",
        value: " ./dist/** ",
        feedbackIds: ["fb-1"],
      }),
    );
    expect(first).toEqual({
      kind: "ok",
      value: "dist/**",
      feedbackUpdated: 1,
      rules: {
        customRules: "",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });
    expect(
      db.raw
        .query(
          `SELECT promoted_at, promoted_kind, promoted_value, promoted_scope
             FROM finding_feedback WHERE id = 'fb-1'`,
        )
        .get(),
    ).toEqual({
      promoted_at: NOW,
      promoted_kind: "path_ignore",
      promoted_value: "dist/**",
      promoted_scope: "workspace",
    });

    const deduped = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "path_ignore",
        value: "/dist/**",
        feedbackIds: ["fb-2"],
      }),
    );
    expect(deduped.value).toBe("dist/**");
    expect(deduped.feedbackUpdated).toBe(1);
    expect(deduped.rules.pathIgnoreGlobs).toEqual(["dist/**"]);

    const empty = await promote(db, {
      scope: "workspace",
      kind: "path_ignore",
      value: " ./ ",
      feedbackIds: ["fb-3"],
    });
    expect(empty).toMatchObject({ kind: "invalid", error: expect.any(String) });
    expect(
      db.raw.query("SELECT promoted_at FROM finding_feedback WHERE id = 'fb-3'").get(),
    ).toEqual({ promoted_at: null });

    const overLong = await promote(db, {
      scope: "workspace",
      kind: "path_ignore",
      value: "a".repeat(PATH_IGNORE_GLOB_MAX_CHARS + 1),
      feedbackIds: ["fb-3"],
    });
    expect(overLong).toMatchObject({ kind: "invalid", error: expect.any(String) });

    const atLength = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "path_ignore",
        value: "a".repeat(PATH_IGNORE_GLOB_MAX_CHARS),
        feedbackIds: ["fb-3"],
      }),
    );
    expect(atLength.rules.pathIgnoreGlobs).toEqual([
      "dist/**",
      "a".repeat(PATH_IGNORE_GLOB_MAX_CHARS),
    ]);
    expect(atLength.feedbackUpdated).toBe(1);

    const fiftyGlobs = Array.from({ length: PATH_IGNORE_GLOBS_MAX }, (_, i) => `d${i}/**`);
    expect(
      await setWorkspaceReviewRules(db, "default", { pathIgnoreGlobs: fiftyGlobs }, RULES_OPTIONS),
    ).toMatchObject({ kind: "ok" });
    const overCount = await promote(db, {
      scope: "workspace",
      kind: "path_ignore",
      value: "extra/**",
      feedbackIds: ["fb-4"],
    });
    expect(overCount).toMatchObject({ kind: "invalid", error: expect.any(String) });
    expect(
      db.raw.query("SELECT promoted_at FROM finding_feedback WHERE id = 'fb-4'").get(),
    ).toEqual({ promoted_at: null });
    expect((await readWorkspaceReviewRules(db, "default")).pathIgnoreGlobs).toHaveLength(
      PATH_IGNORE_GLOBS_MAX,
    );

    const existingAtCap = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "path_ignore",
        value: "d0/**",
        feedbackIds: ["fb-4"],
      }),
    );
    expect(existingAtCap.rules.pathIgnoreGlobs).toHaveLength(PATH_IGNORE_GLOBS_MAX);
    expect(existingAtCap.feedbackUpdated).toBe(1);

    await setWorkspaceReviewRules(
      db,
      "default",
      { pathIgnoreGlobs: fiftyGlobs.slice(0, PATH_IGNORE_GLOBS_MAX - 1) },
      RULES_OPTIONS,
    );
    const fits = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "path_ignore",
        value: "extra/**",
        feedbackIds: ["fb-5"],
      }),
    );
    expect(fits.rules.pathIgnoreGlobs).toHaveLength(PATH_IGNORE_GLOBS_MAX);
    expect(fits.rules.pathIgnoreGlobs[PATH_IGNORE_GLOBS_MAX - 1]).toBe("extra/**");
    expect(fits.feedbackUpdated).toBe(1);
  });

  test("promotes to target scope as a target override and keeps workspace defaults intact", async () => {
    const { db, targetId, secondTargetId } = seedFeedbackFixture();
    addFinding(db, { id: "rf-t1" });
    addFinding(db, { id: "rf-t2", targetId: secondTargetId });
    expectFeedbackOk(await record(db, "fb-t1", "rf-t1", "false_positive"));
    expectFeedbackOk(await record(db, "fb-t2", "rf-t2", "false_positive"));
    expect(
      await setWorkspaceReviewRules(
        db,
        "default",
        { customRules: "ws rule", pathIgnoreGlobs: ["ws/**"] },
        RULES_OPTIONS,
      ),
    ).toMatchObject({ kind: "ok" });

    const first = expectPromotionOk(
      await promote(db, {
        targetId,
        scope: "target",
        kind: "custom_rule",
        value: "target rule",
        feedbackIds: ["fb-t1"],
      }),
    );
    expect(first).toEqual({
      kind: "ok",
      value: "target rule",
      feedbackUpdated: 1,
      rules: {
        customRules: "ws rule\ntarget rule",
        pathIgnoreGlobs: ["ws/**"],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });
    expect(await readWorkspaceReviewRules(db, "default")).toEqual({
      customRules: "ws rule",
      pathIgnoreGlobs: ["ws/**"],
      targetBranches: [],
      outputLanguage: "auto",
    });
    const targetRules = await readTargetReviewRules(db, "default", targetId);
    if (targetRules === null) throw new Error("expected target rules");
    expect(targetRules.effective.customRules).toBe("ws rule\ntarget rule");
    expect(targetRules.overrides.customRules).toBe(true);
    expect(targetRules.defaults.customRules).toBe("ws rule");
    const secondRules = await readTargetReviewRules(db, "default", secondTargetId);
    if (secondRules === null) throw new Error("expected second target rules");
    expect(secondRules.effective.customRules).toBe("ws rule");
    expect(
      db.raw
        .query(
          "SELECT promoted_kind, promoted_value, promoted_scope FROM finding_feedback WHERE id = 'fb-t1'",
        )
        .get(),
    ).toEqual({
      promoted_kind: "custom_rule",
      promoted_value: "target rule",
      promoted_scope: "target",
    });

    const second = expectPromotionOk(
      await promote(db, {
        targetId,
        scope: "target",
        kind: "path_ignore",
        value: "./target/**",
        feedbackIds: ["fb-t1"],
        updatedBy: "bob",
        now: LATER,
      }),
    );
    expect(second.value).toBe("target/**");
    expect(second.rules.pathIgnoreGlobs).toEqual(["ws/**", "target/**"]);
    const updatedRules = await readTargetReviewRules(db, "default", targetId);
    if (updatedRules === null) throw new Error("expected target rules");
    expect(updatedRules.effective.pathIgnoreGlobs).toEqual(["ws/**", "target/**"]);
    expect(updatedRules.overrides.pathIgnoreGlobs).toBe(true);
    expect((await readWorkspaceReviewRules(db, "default")).pathIgnoreGlobs).toEqual(["ws/**"]);
  });

  test("requires a live workspace and live target for promotion", async () => {
    const { db, targetId, otherTargetId } = seedFeedbackFixture();

    expect(
      await promote(db, {
        workspaceId: "ws-missing",
        scope: "workspace",
        kind: "custom_rule",
        value: "rule",
        feedbackIds: [],
      }),
    ).toEqual({ kind: "not_found" });
    expect(
      await promote(db, {
        scope: "target",
        kind: "custom_rule",
        value: "rule",
        feedbackIds: [],
      }),
    ).toEqual({ kind: "not_found" });
    expect(
      await promote(db, {
        targetId: "missing-target",
        scope: "target",
        kind: "custom_rule",
        value: "rule",
        feedbackIds: [],
      }),
    ).toEqual({ kind: "not_found" });
    expect(
      await promote(db, {
        targetId: otherTargetId,
        scope: "target",
        kind: "custom_rule",
        value: "rule",
        feedbackIds: [],
      }),
    ).toEqual({ kind: "not_found" });

    db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = ?").run(NOW, targetId);
    expect(
      await promote(db, {
        targetId,
        scope: "target",
        kind: "custom_rule",
        value: "rule",
        feedbackIds: [],
      }),
    ).toEqual({ kind: "not_found" });
    db.raw.prepare("UPDATE review_targets SET deleted_at = NULL WHERE id = ?").run(targetId);

    db.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = 'default'").run(NOW);
    expect(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "rule",
        feedbackIds: [],
      }),
    ).toEqual({ kind: "not_found" });
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);
  });

  test("rejects invalid scope, kind, or feedbackIds without writing", async () => {
    const { db } = seedFeedbackFixture();
    addFinding(db, { id: "rf-1" });
    expectFeedbackOk(await record(db, "fb-1", "rf-1", "false_positive"));

    const invalidInputs = [
      { scope: "bogus", kind: "custom_rule", feedbackIds: ["fb-1"] },
      { scope: "workspace", kind: "bogus", feedbackIds: ["fb-1"] },
      {
        scope: "workspace",
        kind: "custom_rule",
        feedbackIds: "fb-1" as unknown as string[],
      },
      {
        scope: "workspace",
        kind: "custom_rule",
        feedbackIds: [1] as unknown as string[],
      },
    ];
    for (const invalid of invalidInputs) {
      const result = await promote(db, { ...invalid, value: "rule" });
      expect(result).toMatchObject({ kind: "invalid", error: expect.any(String) });
    }
    expect(await readWorkspaceReviewRules(db, "default")).toEqual(DEFAULT_REVIEW_RULES);
    expect(
      db.raw.query("SELECT promoted_at FROM finding_feedback WHERE id = 'fb-1'").get(),
    ).toEqual({ promoted_at: null });
  });

  test("stamps only matching rows in the promoted workspace and, for target scope, only on the promoted target", async () => {
    const workspaceCase = seedFeedbackFixture();
    addFinding(workspaceCase.db, { id: "rf-d1" });
    addFinding(workspaceCase.db, { id: "rf-d2" });
    addFinding(workspaceCase.db, {
      id: "rf-t2",
      targetId: workspaceCase.secondTargetId,
      repo: "gadgets",
      prNumber: 43,
      publicationId: "pub-fb",
    });
    addOtherFinding(workspaceCase.db, "rf-o1");
    expectFeedbackOk(await record(workspaceCase.db, "fb-d1", "rf-d1", "false_positive"));
    expectFeedbackOk(await record(workspaceCase.db, "fb-d2", "rf-d2", "false_positive"));
    expectFeedbackOk(await record(workspaceCase.db, "fb-t2", "rf-t2", "false_positive"));
    expectFeedbackOk(
      await record(workspaceCase.db, "fb-o1", "rf-o1", "false_positive", {
        workspaceId: "ws-other",
      }),
    );

    const workspaceResult = expectPromotionOk(
      await promote(workspaceCase.db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "rule one",
        feedbackIds: ["fb-d1", "fb-d2", "fb-t2", "fb-o1"],
      }),
    );
    expect(workspaceResult.feedbackUpdated).toBe(3);
    expect(
      workspaceCase.db.raw
        .query(
          "SELECT id, promoted_at, promoted_kind, promoted_value, promoted_scope FROM finding_feedback ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: "fb-d1",
        promoted_at: NOW,
        promoted_kind: "custom_rule",
        promoted_value: "rule one",
        promoted_scope: "workspace",
      },
      {
        id: "fb-d2",
        promoted_at: NOW,
        promoted_kind: "custom_rule",
        promoted_value: "rule one",
        promoted_scope: "workspace",
      },
      {
        id: "fb-o1",
        promoted_at: null,
        promoted_kind: null,
        promoted_value: null,
        promoted_scope: null,
      },
      {
        id: "fb-t2",
        promoted_at: NOW,
        promoted_kind: "custom_rule",
        promoted_value: "rule one",
        promoted_scope: "workspace",
      },
    ]);

    const targetCase = seedFeedbackFixture();
    addFinding(targetCase.db, { id: "rf-t1a" });
    addFinding(targetCase.db, { id: "rf-t1b" });
    addFinding(targetCase.db, {
      id: "rf-t2",
      targetId: targetCase.secondTargetId,
      repo: "gadgets",
      prNumber: 43,
      publicationId: "pub-fb",
    });
    addOtherFinding(targetCase.db, "rf-o1");
    expectFeedbackOk(await record(targetCase.db, "fb-t1a", "rf-t1a", "false_positive"));
    expectFeedbackOk(await record(targetCase.db, "fb-t1b", "rf-t1b", "false_positive"));
    expectFeedbackOk(await record(targetCase.db, "fb-t2", "rf-t2", "false_positive"));
    expectFeedbackOk(
      await record(targetCase.db, "fb-o1", "rf-o1", "false_positive", {
        workspaceId: "ws-other",
      }),
    );

    const targetResult = expectPromotionOk(
      await promote(targetCase.db, {
        targetId: targetCase.targetId,
        scope: "target",
        kind: "custom_rule",
        value: "target rule",
        feedbackIds: ["fb-t1a", "fb-t1b", "fb-t2", "fb-o1"],
        updatedBy: "bob",
        now: LATER,
      }),
    );
    expect(targetResult.feedbackUpdated).toBe(2);
    expect(
      targetCase.db.raw
        .query(
          `SELECT id, promoted_at, promoted_kind, promoted_value, promoted_scope, updated_by, updated_at
             FROM finding_feedback ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: "fb-o1",
        promoted_at: null,
        promoted_kind: null,
        promoted_value: null,
        promoted_scope: null,
        updated_by: "alice",
        updated_at: NOW,
      },
      {
        id: "fb-t1a",
        promoted_at: LATER,
        promoted_kind: "custom_rule",
        promoted_value: "target rule",
        promoted_scope: "target",
        updated_by: "bob",
        updated_at: LATER,
      },
      {
        id: "fb-t1b",
        promoted_at: LATER,
        promoted_kind: "custom_rule",
        promoted_value: "target rule",
        promoted_scope: "target",
        updated_by: "bob",
        updated_at: LATER,
      },
      {
        id: "fb-t2",
        promoted_at: null,
        promoted_kind: null,
        promoted_value: null,
        promoted_scope: null,
        updated_by: "alice",
        updated_at: NOW,
      },
    ]);
  });

  test("stamps more than 90 feedback rows in D1-safe chunks", async () => {
    const { db } = seedFeedbackFixture();
    const feedbackIds: string[] = [];
    for (let index = 0; index < 95; index += 1) {
      const id = `fb-${String(index).padStart(2, "0")}`;
      const findingRowId = addFinding(db, {
        id: `rf-${String(index).padStart(2, "0")}`,
      });
      expectFeedbackOk(await record(db, id, findingRowId, "false_positive"));
      feedbackIds.push(id);
    }

    const result = expectPromotionOk(
      await promote(db, {
        scope: "workspace",
        kind: "custom_rule",
        value: "bulk rule",
        feedbackIds,
      }),
    );
    expect(result.feedbackUpdated).toBe(95);
    expect(result.rules.customRules).toBe("bulk rule");
    expect(
      db.raw
        .query(
          `SELECT count(*) AS n FROM finding_feedback
            WHERE promoted_at = ? AND promoted_kind = 'custom_rule'
              AND promoted_value = 'bulk rule' AND promoted_scope = 'workspace'`,
        )
        .get(NOW),
    ).toEqual({ n: 95 });
    const boundCounts = db.boundValueCounts ?? [];
    expect(boundCounts.length).toBeGreaterThan(0);
    expect(Math.max(...boundCounts)).toBeLessThanOrEqual(100);
  });
});
