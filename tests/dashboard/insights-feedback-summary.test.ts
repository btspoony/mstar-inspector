import { describe, expect, test } from "bun:test";
import {
  createInsightsStore,
  type FeedbackSummary,
  type InsightsD1,
  type QualityMetrics,
} from "../../src/dashboard/insights-store";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";

const DAY_MS = 86_400_000;
const WORKSPACE = "default";
const OTHER_WORKSPACE = "ws-other";
const SHA = "a".repeat(40);

const isoAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

const ZERO_FEEDBACK_SUMMARY: FeedbackSummary = {
  total_feedback: 0,
  helpful_count: 0,
  false_positive_count: 0,
  intentional_count: 0,
  noisy_style_count: 0,
  precision_rate: null,
  top_false_positive_categories: [],
};

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?, ?, ?, NULL, '2026-01-01T00:00:00.000Z', NULL)`,
    )
    .run(id, id, id);
}

function seedPublication(
  db: TestD1,
  opts: { id: string; appId: string; owner: string; repo: string; prNumber: number },
): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, ?, 123, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(opts.id, opts.appId, opts.owner, opts.repo, opts.prNumber, SHA);
}

function seedFeedbackFixture(db: TestD1): void {
  seedWorkspace(db, WORKSPACE);
  seedWorkspace(db, OTHER_WORKSPACE);
  seedBot(db, "bot-a", 7001, { workspaceId: WORKSPACE });
  seedTarget(db, "bot-a", {
    id: "target-a",
    workspaceId: WORKSPACE,
    repoOwner: "Acme",
    repoName: "Widgets",
    repoId: 1001,
  });
  seedTarget(db, "bot-a", {
    id: "target-b",
    workspaceId: WORKSPACE,
    repoOwner: "acme",
    repoName: "portal",
    repoId: 1002,
  });
  seedBot(db, "bot-other", 8001, { workspaceId: OTHER_WORKSPACE });
  seedTarget(db, "bot-other", {
    id: "target-other",
    workspaceId: OTHER_WORKSPACE,
    repoOwner: "other",
    repoName: "repo",
    repoId: 2001,
  });
  seedPublication(db, { id: "pub-a", appId: "bot-a", owner: "Acme", repo: "Widgets", prNumber: 1 });
  seedPublication(db, { id: "pub-b", appId: "bot-a", owner: "acme", repo: "portal", prNumber: 2 });
  seedPublication(db, { id: "pub-other", appId: "bot-other", owner: "other", repo: "repo", prNumber: 7 });
}

type FeedbackSpec = {
  id: string;
  signal: "helpful" | "false_positive" | "intentional" | "noisy_style";
  category?: string | null;
  daysAgo?: number;
  workspaceId?: string;
  targetId?: string;
  appId?: string;
  publicationId?: string;
  owner?: string;
  repo?: string;
  prNumber?: number;
};

function seedFeedback(db: TestD1, spec: FeedbackSpec): void {
  const workspaceId = spec.workspaceId ?? WORKSPACE;
  const targetId = spec.targetId ?? "target-a";
  const appId = spec.appId ?? "bot-a";
  const publicationId = spec.publicationId ?? "pub-a";
  const owner = spec.owner ?? "Acme";
  const repo = spec.repo ?? "Widgets";
  const prNumber = spec.prNumber ?? 1;
  const findingRowId = `rf-${spec.id}`;
  const findingId = `finding-${spec.id}`;
  const createdAt = isoAgo(spec.daysAgo ?? 1);

  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 123, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'open', 1000, 1000, ?)`,
    )
    .run(
      findingRowId,
      appId,
      owner,
      repo,
      prNumber,
      findingId,
      JSON.stringify({ title: "Finding", category: spec.category ?? null }),
      publicationId,
      publicationId,
      SHA,
      SHA,
      targetId,
    );
  db.raw
    .prepare(
      `INSERT INTO finding_feedback
         (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
          signal, note, category, file_path, merge_class, created_by, created_at,
          updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, 'alice', ?, 'alice', ?)`,
    )
    .run(
      spec.id,
      workspaceId,
      targetId,
      findingRowId,
      owner,
      repo,
      prNumber,
      findingId,
      spec.signal,
      spec.category === undefined ? null : spec.category,
      createdAt,
      createdAt,
    );
}

function collectKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      collectKeys(child, out);
    }
  }
  return out;
}

type CapturedStatement = { sql: string; binds: unknown[] };

type CapturedStmt = {
  bind(...values: unknown[]): CapturedStmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
};

function captureD1(db: TestD1): { d1: InsightsD1; captured: CapturedStatement[] } {
  const captured: CapturedStatement[] = [];
  const d1: InsightsD1 = {
    prepare(query: string) {
      const entry: CapturedStatement = { sql: query, binds: [] };
      const inner = db.prepare(query);
      const stmt: CapturedStmt = {
        bind(...values: unknown[]) {
          entry.binds = values;
          inner.bind(...values);
          return stmt;
        },
        first<T = Record<string, unknown>>() {
          return inner.first<T>();
        },
        all<T = Record<string, unknown>>() {
          return inner.all<T>();
        },
      };
      captured.push(entry);
      return stmt;
    },
  };
  return { d1, captured };
}

function feedbackStatements(captured: CapturedStatement[]): CapturedStatement[] {
  return captured.filter((stmt) => stmt.sql.includes("finding_feedback"));
}

describe("createInsightsStore qualityMetrics.feedback_summary", () => {
  test("empty workspace returns exact zero defaults and keeps the additive key", async () => {
    const db = createMigratedTestD1();

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });

    expect(insights.qualityMetrics.feedback_summary).toEqual(ZERO_FEEDBACK_SUMMARY);
    expect(Object.keys(insights.qualityMetrics)).toContain("feedback_summary");
  });

  test("counts each signal, sums total_feedback, and computes precision without intentional", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-h1", signal: "helpful" });
    seedFeedback(db, { id: "fb-h2", signal: "helpful" });
    seedFeedback(db, { id: "fb-fp1", signal: "false_positive", category: "logic" });
    seedFeedback(db, { id: "fb-int1", signal: "intentional" });
    seedFeedback(db, { id: "fb-int2", signal: "intentional" });
    seedFeedback(db, { id: "fb-int3", signal: "intentional" });
    seedFeedback(db, { id: "fb-noisy1", signal: "noisy_style", category: "style" });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const summary = insights.qualityMetrics.feedback_summary;

    expect(summary).toEqual({
      total_feedback: 7,
      helpful_count: 2,
      false_positive_count: 1,
      intentional_count: 3,
      noisy_style_count: 1,
      precision_rate: 0.5,
      top_false_positive_categories: [
        { category: "logic", count: 1 },
        { category: "style", count: 1 },
      ],
    });
    // intentional is excluded from the denominator: 2 / (2 + 1 + 1), not 2 / 7.
    expect(summary.precision_rate).toBeCloseTo(2 / 4);
  });

  test("precision_rate is null when the denominator is zero even with intentional feedback", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-int1", signal: "intentional" });
    seedFeedback(db, { id: "fb-int2", signal: "intentional" });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const summary = insights.qualityMetrics.feedback_summary;

    expect(summary.total_feedback).toBe(2);
    expect(summary.intentional_count).toBe(2);
    expect(summary.precision_rate).toBeNull();
  });

  test("top_false_positive_categories normalizes, filters signals and empty categories, and limits to 10 with ASC ties", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);

    seedFeedback(db, { id: "fb-pop1", signal: "false_positive", category: " Popular " });
    seedFeedback(db, { id: "fb-pop2", signal: "false_positive", category: "popular" });
    seedFeedback(db, { id: "fb-pop3", signal: "noisy_style", category: "POPULAR" });
    seedFeedback(db, { id: "fb-helpful", signal: "helpful", category: "excluded-helpful" });
    seedFeedback(db, { id: "fb-intentional", signal: "intentional", category: "excluded-intentional" });
    seedFeedback(db, { id: "fb-null", signal: "false_positive", category: null });
    seedFeedback(db, { id: "fb-empty", signal: "false_positive", category: "" });
    seedFeedback(db, { id: "fb-space", signal: "noisy_style", category: "   " });
    const tied = [
      "delta",
      "alpha",
      "charlie",
      "bravo",
      "echo",
      "foxtrot",
      "golf",
      "hotel",
      "india",
      "juliet",
      "kilo",
      "lima",
    ];
    tied.forEach((category, index) => {
      seedFeedback(db, { id: `fb-tie-${index}`, signal: "false_positive", category });
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const summary = insights.qualityMetrics.feedback_summary;

    expect(summary.top_false_positive_categories).toEqual([
      { category: "popular", count: 3 },
      { category: "alpha", count: 1 },
      { category: "bravo", count: 1 },
      { category: "charlie", count: 1 },
      { category: "delta", count: 1 },
      { category: "echo", count: 1 },
      { category: "foxtrot", count: 1 },
      { category: "golf", count: 1 },
      { category: "hotel", count: 1 },
      { category: "india", count: 1 },
    ]);
    expect(summary.top_false_positive_categories.some((row) => row.category.startsWith("excluded"))).toBe(false);
    expect(summary.top_false_positive_categories).toHaveLength(10);
  });

  test("tenant isolation excludes another workspace's feedback for workspace and target scopes", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-mine-a", signal: "helpful" });
    seedFeedback(db, { id: "fb-mine-b", signal: "false_positive", category: "mine", targetId: "target-b", publicationId: "pub-b", owner: "acme", repo: "portal", prNumber: 2 });
    seedFeedback(db, {
      id: "fb-other",
      signal: "noisy_style",
      category: "foreign",
      workspaceId: OTHER_WORKSPACE,
      targetId: "target-other",
      appId: "bot-other",
      publicationId: "pub-other",
      owner: "other",
      repo: "repo",
      prNumber: 7,
    });

    const workspaceInsights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(workspaceInsights.qualityMetrics.feedback_summary).toEqual({
      total_feedback: 2,
      helpful_count: 1,
      false_positive_count: 1,
      intentional_count: 0,
      noisy_style_count: 0,
      precision_rate: 0.5,
      top_false_positive_categories: [{ category: "mine", count: 1 }],
    });

    const targetA = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-a",
      workspaceId: WORKSPACE,
    });
    expect(targetA.qualityMetrics.feedback_summary).toEqual({
      total_feedback: 1,
      helpful_count: 1,
      false_positive_count: 0,
      intentional_count: 0,
      noisy_style_count: 0,
      precision_rate: 1,
      top_false_positive_categories: [],
    });

    const other = await createInsightsStore(db, { kind: "workspace", workspaceId: OTHER_WORKSPACE });
    expect(other.qualityMetrics.feedback_summary).toEqual({
      total_feedback: 1,
      helpful_count: 0,
      false_positive_count: 0,
      intentional_count: 0,
      noisy_style_count: 1,
      precision_rate: 0,
      top_false_positive_categories: [{ category: "foreign", count: 1 }],
    });

    const mismatched = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-a",
      workspaceId: OTHER_WORKSPACE,
    });
    expect(mismatched.qualityMetrics.feedback_summary).toEqual(ZERO_FEEDBACK_SUMMARY);
  });

  test("soft-deleted targets are excluded from feedback_summary in both scopes", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedTarget(db, "bot-a", {
      id: "target-del",
      workspaceId: WORKSPACE,
      repoOwner: "acme",
      repoName: "gone",
      repoId: 1003,
    });
    seedPublication(db, { id: "pub-del", appId: "bot-a", owner: "acme", repo: "gone", prNumber: 3 });
    seedFeedback(db, { id: "fb-live", signal: "helpful" });
    seedFeedback(db, {
      id: "fb-del",
      signal: "false_positive",
      category: "gone",
      targetId: "target-del",
      publicationId: "pub-del",
      owner: "acme",
      repo: "gone",
      prNumber: 3,
    });
    db.raw.prepare("UPDATE review_targets SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 'target-del'").run();

    const workspaceInsights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(workspaceInsights.qualityMetrics.feedback_summary).toEqual({
      total_feedback: 1,
      helpful_count: 1,
      false_positive_count: 0,
      intentional_count: 0,
      noisy_style_count: 0,
      precision_rate: 1,
      top_false_positive_categories: [],
    });

    const deletedTarget = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-del",
      workspaceId: WORKSPACE,
    });
    expect(deletedTarget.qualityMetrics.feedback_summary).toEqual(ZERO_FEEDBACK_SUMMARY);
  });

  test("workspace repo filter narrows by live target identity case-insensitively and is ignored for target scope", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-a", signal: "helpful", repo: "historical-widgets-name" });
    seedFeedback(db, {
      id: "fb-b",
      signal: "false_positive",
      category: "portal-only",
      targetId: "target-b",
      publicationId: "pub-b",
      owner: "acme",
      repo: "portal",
      prNumber: 2,
    });

    const filtered = await createInsightsStore(db, {
      kind: "workspace",
      workspaceId: WORKSPACE,
      repo: { owner: "ACME", repo: "WIDGETS" },
    });
    expect(filtered.qualityMetrics.feedback_summary).toEqual({
      total_feedback: 1,
      helpful_count: 1,
      false_positive_count: 0,
      intentional_count: 0,
      noisy_style_count: 0,
      precision_rate: 1,
      top_false_positive_categories: [],
    });

    const none = await createInsightsStore(db, {
      kind: "workspace",
      workspaceId: WORKSPACE,
      repo: { owner: "acme", repo: "missing" },
    });
    expect(none.qualityMetrics.feedback_summary).toEqual(ZERO_FEEDBACK_SUMMARY);

    const targetScope = { kind: "target", targetId: "target-a", workspaceId: WORKSPACE } as const;
    const unfiltered = await createInsightsStore(db, targetScope);
    const staleRepo = await createInsightsStore(db, {
      ...targetScope,
      repo: { owner: "nobody", repo: "nowhere" },
    });
    expect(staleRepo.qualityMetrics.feedback_summary).toEqual(unfiltered.qualityMetrics.feedback_summary);
    expect(staleRepo.qualityMetrics.feedback_summary.total_feedback).toBe(1);
  });

  test("windowDays clamps at 90 and filters on finding_feedback.created_at", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-45d", signal: "helpful", daysAgo: 45 });
    seedFeedback(db, { id: "fb-100d", signal: "false_positive", category: "ancient", daysAgo: 100 });

    const d30 = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(d30.qualityMetrics.feedback_summary).toEqual(ZERO_FEEDBACK_SUMMARY);

    const d90 = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE, windowDays: 90 });
    expect(d90.qualityMetrics.feedback_summary.total_feedback).toBe(1);
    expect(d90.qualityMetrics.feedback_summary.helpful_count).toBe(1);

    const clamped = await createInsightsStore(db, {
      kind: "workspace",
      workspaceId: WORKSPACE,
      windowDays: 200,
    });
    expect(clamped.qualityMetrics.feedback_summary).toEqual(d90.qualityMetrics.feedback_summary);
  });

  test("feedback_summary contains zero internal RP keys anywhere in its payload", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-h", signal: "helpful" });
    seedFeedback(db, { id: "fb-fp", signal: "false_positive", category: "logic" });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const summary = insights.qualityMetrics.feedback_summary;
    const keys = collectKeys(summary);

    expect(keys.filter((key) => /rp/i.test(key))).toEqual([]);
    expect(JSON.stringify(summary)).not.toMatch(/"rp|_rp|rp_/i);
  });

  test("the finding_feedback statement carries ff.workspace_id = ? and a constant bind count", async () => {
    const captureFor = async (targets: number): Promise<CapturedStatement[]> => {
      const db = createMigratedTestD1();
      seedWorkspace(db, WORKSPACE);
      seedBot(db, "bot-bind", 7101, { workspaceId: WORKSPACE });
      for (let index = 0; index < targets; index += 1) {
        seedTarget(db, "bot-bind", {
          id: `target-bind-${index}`,
          workspaceId: WORKSPACE,
          repoOwner: "acme",
          repoName: `repo-${index}`,
          repoId: 8100 + index,
        });
      }
      const { d1, captured } = captureD1(db);
      await createInsightsStore(d1, { kind: "workspace", workspaceId: WORKSPACE });
      return feedbackStatements(captured);
    };

    const oneTarget = await captureFor(1);
    const twoTargets = await captureFor(2);

    expect(oneTarget).toHaveLength(1);
    expect(twoTargets).toHaveLength(1);
    expect(twoTargets[0]!.binds.length).toBe(oneTarget[0]!.binds.length);
    for (const stmt of [...oneTarget, ...twoTargets]) {
      expect(stmt.sql).toContain("ff.workspace_id = ?");
      expect(stmt.binds).toContain(WORKSPACE);
    }
  });

  test("EXPLAIN QUERY PLAN uses idx_finding_feedback_ws_signal for the finding_feedback statement", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);
    seedFeedback(db, { id: "fb-h", signal: "helpful" });
    seedFeedback(db, { id: "fb-fp", signal: "false_positive", category: "logic" });

    const { d1, captured } = captureD1(db);
    await createInsightsStore(d1, {
      kind: "workspace",
      workspaceId: WORKSPACE,
      repo: { owner: "Acme", repo: "Widgets" },
    });
    const statements = feedbackStatements(captured);
    expect(statements).toHaveLength(1);
    const stmt = statements[0]!;
    const plan = (
      db.raw.query(`EXPLAIN QUERY PLAN ${stmt.sql}`).all(...(stmt.binds as Array<string | number | null>)) as Array<{
        detail: string;
      }>
    )
      .map((row) => row.detail)
      .join("\n");
    // Actual plan: both UNION ALL branches SEARCH ff USING INDEX
    // idx_finding_feedback_ws_signal (signal branch on workspace_id=?; category
    // branch on workspace_id=? AND signal=? AND created_at>?), plus a co-routine
    // scan of the limited subquery and no full scan of finding_feedback.
    expect(plan.match(/USING INDEX idx_finding_feedback_ws_signal/g), stmt.sql).toHaveLength(2);
    expect(plan, stmt.sql).not.toMatch(/SCAN (?:ff|finding_feedback)\b/);
  });

  test("QualityMetrics remains additive: every existing key keeps its shape", async () => {
    const db = createMigratedTestD1();
    seedFeedbackFixture(db);

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const existingKeys: Array<keyof QualityMetrics> = [
      "total_findings",
      "addressed_count",
      "dismissed_count",
      "open_count",
      "addressed_rate",
      "dismissal_rate",
      "by_merge_class",
      "verified_fix_count",
      "non_fix_dismissal_count",
      "unverifiable_count",
      "unverifiable_by_reason",
      "top_categories",
      "hotspot_files",
      "total_credit_micros",
      "cost_per_addressed_finding_micros",
      "by_bot",
    ];
    for (const key of existingKeys) {
      expect(Object.keys(insights.qualityMetrics)).toContain(key);
    }
  });
});
