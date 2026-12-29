import { describe, expect, test } from "bun:test";
import { createInsightsStore, type InsightsD1, type QualityMetrics } from "../../src/dashboard/insights-store";
import { reviewedAt } from "../helpers/insights-dates";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";

const DAY_MS = 86_400_000;
const WORKSPACE = "default";
const OTHER_WORKSPACE = "ws-other";

const msAgo = (days: number): number => Date.now() - days * DAY_MS;
const isoAgo = (days: number): string => new Date(msAgo(days)).toISOString();

const EMPTY_QUALITY_METRICS: QualityMetrics = {
  total_findings: 0,
  addressed_count: 0,
  dismissed_count: 0,
  open_count: 0,
  addressed_rate: null,
  dismissal_rate: null,
  first_pass_rate: null,
  first_pass_reviews: 0,
  first_pass_passed: 0,
  median_fix_cycle_ms: null,
  by_merge_class: {
    "must-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
    "should-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
    "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
    nit: { total: 0, addressed: 0, dismissed: 0, open: 0 },
  },
  verified_fix_count: 0,
  non_fix_dismissal_count: 0,
  unverifiable_count: 0,
  unverifiable_by_reason: {},
  top_categories: [],
  hotspot_files: [],
  total_credit_micros: 0,
  cost_per_addressed_finding_micros: null,
  by_bot: [],
  feedback_summary: {
    total_feedback: 0,
    helpful_count: 0,
    false_positive_count: 0,
    intentional_count: 0,
    noisy_style_count: 0,
    precision_rate: null,
    top_false_positive_categories: [],
  },
};

type TenantSpec = {
  workspaceId: string;
  botId: string;
  targetId: string;
  owner: string;
  repo: string;
  repoId: number;
  githubAppId: number;
};

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?, ?, ?, NULL, '2026-01-01T00:00:00.000Z', NULL)`,
    )
    .run(id, id, id);
}

function seedTenant(db: TestD1, spec: TenantSpec): void {
  seedWorkspace(db, spec.workspaceId);
  seedBot(db, spec.botId, spec.githubAppId, { workspaceId: spec.workspaceId });
  seedTarget(db, spec.botId, {
    id: spec.targetId,
    workspaceId: spec.workspaceId,
    repoId: spec.repoId,
    repoOwner: spec.owner,
    repoName: spec.repo,
  });
}

function seedReview(
  db: TestD1,
  opts: {
    id: string;
    targetId: string;
    botId: string;
    owner: string;
    repo: string;
    prNumber: number;
    daysAgo?: number;
    verdict?: string;
    headSha?: string;
    round?: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict,
          summary_md, envelope, app_id, target_id, bot_id, round)
       VALUES (?, 123, ?, ?, ?, ?, ?, ?, 's', '{}', ?, ?, ?, ?)`,
    )
    .run(
      opts.id,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.headSha ?? `sha-${opts.id}`,
      reviewedAt(opts.daysAgo ?? 1),
      opts.verdict ?? "ship it",
      opts.botId,
      opts.targetId,
      opts.botId,
      opts.round ?? null,
    );
}

function seedPublication(
  db: TestD1,
  opts: { id: string; botId: string; owner: string; repo: string; prNumber: number },
): void {
  const now = Date.now();
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms, recovery_state)
       VALUES (?, ?, 123, ?, ?, ?, ?, 'review', 'applied', '{}', ?, ?, 'done')`,
    )
    .run(opts.id, opts.botId, opts.owner, opts.repo, opts.prNumber, `sha-${opts.id}`, now, now);
}

function seedFinding(
  db: TestD1,
  opts: {
    id: string;
    botId: string;
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
    publicationId: string;
    state?: "open" | "addressed" | "dismissed";
    daysAgo?: number;
    original: Record<string, unknown>;
    firstSeenSha?: string;
    firstSeenRound?: number;
  },
): void {
  const createdMs = msAgo(opts.daysAgo ?? 1);
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 123, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.id,
      opts.botId,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.id,
      JSON.stringify(opts.original),
      opts.publicationId,
      opts.publicationId,
      opts.firstSeenSha ?? "sha",
      opts.firstSeenSha ?? "sha",
      opts.firstSeenRound ?? 1,
      opts.firstSeenRound ?? 1,
      opts.state ?? "open",
      createdMs,
      createdMs,
      opts.targetId,
    );
}

function seedRound(
  db: TestD1,
  opts: {
    id: string;
    findingRowId: string;
    publicationId: string;
    disposition: string;
    reason?: string | null;
    daysAgo?: number;
  },
): void {
  const assessment = { disposition: opts.disposition, reason: opts.reason ?? null };
  db.raw
    .prepare(
      `INSERT INTO review_finding_rounds
         (id, finding_row_id, publication_id, head_sha, round, assessment_json, created_ms)
       VALUES (?, ?, ?, ?, 2, ?, ?)`,
    )
    .run(
      opts.id,
      opts.findingRowId,
      opts.publicationId,
      `sha-${opts.id}`,
      JSON.stringify(assessment),
      msAgo(opts.daysAgo ?? 1),
    );
}

function seedUsage(
  db: TestD1,
  opts: {
    reviewId: string;
    seq?: number;
    token: string;
    workspaceId?: string;
    daysAgo?: number;
    botId?: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, bot_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.reviewId,
      opts.seq ?? 1,
      opts.token,
      opts.workspaceId ?? WORKSPACE,
      isoAgo(opts.daysAgo ?? 1),
      opts.botId === undefined ? null : opts.botId,
    );
}

function seedLot(
  db: TestD1,
  id: string,
  opts: { workspaceId?: string; grantedMicros?: number; remainingMicros?: number; sequence?: number } = {},
): void {
  const granted = opts.grantedMicros ?? 100_000_000;
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots
         (id, workspace_id, source, granted_micros, remaining_micros, expires_at,
          sequence, catalog_version_id, source_ref, created_at)
       VALUES (?, ?, 'free', ?, ?, NULL, ?, NULL, NULL, '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, opts.workspaceId ?? WORKSPACE, granted, opts.remainingMicros ?? granted, opts.sequence ?? 1);
}

function seedEntry(
  db: TestD1,
  opts: {
    id: string;
    workspaceId?: string;
    lotId?: string | null;
    kind: "grant" | "consume" | "expire" | "revoke" | "adjust";
    amountMicros: number;
    reviewId?: string | null;
    seq?: number | null;
    executionToken?: string | null;
    daysAgo?: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO billing_credit_entries
         (id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
          execution_token, catalog_version_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      opts.id,
      opts.workspaceId ?? WORKSPACE,
      opts.lotId ?? null,
      opts.kind,
      opts.amountMicros,
      opts.reviewId ?? null,
      opts.seq ?? null,
      opts.executionToken ?? null,
      isoAgo(opts.daysAgo ?? 1),
    );
}

function seedLegacyFinding(db: TestD1, id: string, reviewId: string, severity: string): void {
  db.raw
    .prepare(
      `INSERT INTO findings (id, review_id, severity, category, title, body, fingerprint)
       VALUES (?, ?, ?, 'logic', 't', 'b', NULL)`,
    )
    .run(id, reviewId, severity);
}

/**
 * Workspace `default` fixture:
 * - target-a (Acme/Widgets, bot-a) + target-b (acme/portal, bot-b)
 * - 6 lifecycle findings (including unknown/missing mergeClass, empty category,
 *   whitespace filePath) across both targets
 * - recheck rounds covering addressed, dismissed, and unverifiable reasons
 *   (including empty/missing reason -> "unknown")
 * - usage events and consume entries (including a multi-lot fan-out and
 *   non-consume entries that must be ignored)
 */
function seedBaseFixture(db: TestD1): void {
  seedTenant(db, {
    workspaceId: WORKSPACE,
    botId: "bot-a",
    targetId: "target-a",
    owner: "Acme",
    repo: "Widgets",
    repoId: 1001,
    githubAppId: 7001,
  });
  seedTenant(db, {
    workspaceId: WORKSPACE,
    botId: "bot-b",
    targetId: "target-b",
    owner: "acme",
    repo: "portal",
    repoId: 1002,
    githubAppId: 7002,
  });

  seedReview(db, {
    id: "r1",
    targetId: "target-a",
    botId: "bot-a",
    owner: "Acme",
    repo: "Widgets",
    prNumber: 1,
    daysAgo: 1,
    verdict: "needs fixes",
  });
  seedReview(db, {
    id: "r2",
    targetId: "target-b",
    botId: "bot-b",
    owner: "acme",
    repo: "portal",
    prNumber: 2,
    daysAgo: 2,
    verdict: "approved",
  });
  seedLegacyFinding(db, "legacy-f1", "r1", "must-fix");
  seedLegacyFinding(db, "legacy-f2", "r2", "nit");

  seedPublication(db, { id: "pub-r1", botId: "bot-a", owner: "Acme", repo: "Widgets", prNumber: 1 });
  seedPublication(db, { id: "pub-r1-extra", botId: "bot-a", owner: "Acme", repo: "Widgets", prNumber: 1 });
  seedPublication(db, { id: "pub-r2", botId: "bot-b", owner: "acme", repo: "portal", prNumber: 2 });

  const findingBase = { owner: "Acme", repo: "Widgets", prNumber: 1, botId: "bot-a", targetId: "target-a" };
  seedFinding(db, {
    ...findingBase,
    id: "f1",
    publicationId: "pub-r1",
    state: "addressed",
    original: { mergeClass: "must-fix", category: " Logic ", filePath: "src/a.ts" },
  });
  seedFinding(db, {
    ...findingBase,
    id: "f2",
    publicationId: "pub-r1",
    state: "open",
    original: { mergeClass: "should-fix", category: "logic", filePath: "src/a.ts" },
  });
  seedFinding(db, {
    ...findingBase,
    id: "f4",
    publicationId: "pub-r1",
    state: "open",
    original: { mergeClass: "may-fix", category: "", filePath: "   " },
  });
  seedFinding(db, {
    ...findingBase,
    id: "f5",
    publicationId: "pub-r1",
    state: "open",
    original: { mergeClass: null, category: null, filePath: null },
  });
  seedFinding(db, {
    ...findingBase,
    id: "f6",
    publicationId: "pub-r1",
    state: "dismissed",
    original: { mergeClass: "unknown-class", category: "Security", filePath: "src/c.ts" },
  });
  seedFinding(db, {
    id: "f3",
    botId: "bot-b",
    targetId: "target-b",
    owner: "acme",
    repo: "portal",
    prNumber: 2,
    publicationId: "pub-r2",
    state: "dismissed",
    daysAgo: 2,
    original: { mergeClass: "nit", category: "Style", filePath: "src/b.ts" },
  });

  seedRound(db, { id: "rnd1", findingRowId: "f1", publicationId: "pub-r1-extra", disposition: "addressed", reason: "verified-fix" });
  seedRound(db, { id: "rnd2", findingRowId: "f2", publicationId: "pub-r1-extra", disposition: "unverifiable", reason: "stale-head" });
  seedRound(db, { id: "rnd3", findingRowId: "f2", publicationId: "pub-r2", disposition: "unverifiable", reason: "conflict" });
  seedRound(db, { id: "rnd4", findingRowId: "f3", publicationId: "pub-r2", disposition: "dismissed", reason: "non-fix-dismissal", daysAgo: 2 });
  seedRound(db, { id: "rnd5", findingRowId: "f4", publicationId: "pub-r1", disposition: "unverifiable", reason: "" });
  seedRound(db, { id: "rnd6", findingRowId: "f6", publicationId: "pub-r1", disposition: "unverifiable", reason: null });
  seedRound(db, { id: "rnd7", findingRowId: "f5", publicationId: "pub-r1", disposition: "unverifiable", reason: "budget" });

  seedUsage(db, { reviewId: "r1", seq: 1, token: "tok-r1-1", daysAgo: 1, botId: "bot-a" });
  seedUsage(db, { reviewId: "r1", seq: 2, token: "tok-r1-2", daysAgo: 1, botId: "bot-a" });
  seedUsage(db, { reviewId: "r2", seq: 1, token: "tok-r2-1", daysAgo: 2, botId: "bot-b" });

  seedLot(db, "lot-a", { grantedMicros: 300_000, remainingMicros: 300_000, sequence: 1 });
  seedLot(db, "lot-b", { grantedMicros: 1_000_000, remainingMicros: 1_000_000, sequence: 2 });
  seedLot(db, "lot-revoke", { grantedMicros: 1_000, remainingMicros: 0, sequence: 10 });
  seedLot(db, "lot-expire", { grantedMicros: 1_000, remainingMicros: 0, sequence: 11 });
  seedLot(db, "lot-adjust", { grantedMicros: 1_000, remainingMicros: 0, sequence: 12 });

  seedEntry(db, { id: "grant-a", lotId: "lot-a", kind: "grant", amountMicros: 300_000 });
  seedEntry(db, { id: "grant-b", lotId: "lot-b", kind: "grant", amountMicros: 1_000_000 });
  seedEntry(db, { id: "consume-r1-1-a", lotId: "lot-a", kind: "consume", amountMicros: -300_000, reviewId: "r1", seq: 1, executionToken: "tok-r1-1" });
  seedEntry(db, { id: "consume-r1-1-b", lotId: "lot-b", kind: "consume", amountMicros: -200_000, reviewId: "r1", seq: 1, executionToken: "tok-r1-1" });
  seedEntry(db, { id: "consume-r1-2", lotId: "lot-b", kind: "consume", amountMicros: -100_000, reviewId: "r1", seq: 2, executionToken: "tok-r1-2" });
  seedEntry(db, { id: "consume-r2-1", lotId: "lot-b", kind: "consume", amountMicros: -400_000, reviewId: "r2", seq: 1, executionToken: "tok-r2-1" });
  seedEntry(db, { id: "revoke-x", lotId: "lot-revoke", kind: "revoke", amountMicros: -5_000 });
  seedEntry(db, { id: "expire-x", lotId: "lot-expire", kind: "expire", amountMicros: -7_000 });
  seedEntry(db, { id: "adjust-x", lotId: "lot-adjust", kind: "adjust", amountMicros: 9_000 });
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

describe("createInsightsStore qualityMetrics", () => {
  test("empty workspace returns zero-filled defaults with null rates and cost", async () => {
    const db = createMigratedTestD1();
    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });

    expect(insights.qualityMetrics).toEqual(EMPTY_QUALITY_METRICS);
    expect(insights.reviewsTotal).toBe(0);
    expect(insights.findingsBySeverity).toEqual([]);
    expect(insights.verdictDistribution).toEqual([]);
    expect(insights.repos).toEqual([]);
  });

  test("aggregates lifecycle, recheck, categories, hotspots, cost, and by_bot over the base fixture", async () => {
    const db = createMigratedTestD1();
    seedBaseFixture(db);

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const qm = insights.qualityMetrics;

    expect(qm.total_findings).toBe(6);
    expect(qm.addressed_count).toBe(1);
    expect(qm.dismissed_count).toBe(2);
    expect(qm.open_count).toBe(3);
    expect(qm.addressed_rate).toBeCloseTo(1 / 6);
    expect(qm.dismissal_rate).toBeCloseTo(2 / 6);
    expect(qm.by_merge_class).toEqual({
      "must-fix": { total: 1, addressed: 1, dismissed: 0, open: 0 },
      "should-fix": { total: 1, addressed: 0, dismissed: 0, open: 1 },
      "may-fix": { total: 1, addressed: 0, dismissed: 0, open: 1 },
      nit: { total: 1, addressed: 0, dismissed: 1, open: 0 },
    });

    expect(qm.verified_fix_count).toBe(1);
    expect(qm.non_fix_dismissal_count).toBe(1);
    expect(qm.unverifiable_count).toBe(5);
    expect(qm.unverifiable_by_reason).toEqual({
      budget: 1,
      conflict: 1,
      "stale-head": 1,
      unknown: 2,
    });
    expect(Object.keys(qm.unverifiable_by_reason)).toEqual(["budget", "conflict", "stale-head", "unknown"]);

    expect(qm.top_categories).toEqual([
      { category: "logic", count: 2 },
      { category: "uncategorized", count: 2 },
      { category: "security", count: 1 },
      { category: "style", count: 1 },
    ]);

    expect(qm.hotspot_files).toEqual([
      { repo: "Acme/Widgets", file_path: "src/a.ts", total: 2, addressed: 1, open: 1, must_fix: 1 },
      { repo: "Acme/Widgets", file_path: "src/c.ts", total: 1, addressed: 0, open: 0, must_fix: 0 },
      { repo: "acme/portal", file_path: "src/b.ts", total: 1, addressed: 0, open: 0, must_fix: 0 },
    ]);

    expect(qm.total_credit_micros).toBe(1_000_000);
    expect(qm.cost_per_addressed_finding_micros).toBe(1_000_000);
    expect(qm.by_bot).toEqual([
      {
        bot_id: "bot-a",
        bot_name: "bot-a",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 1,
        total_credit_micros: 600_000,
        cost_per_addressed_finding_micros: 600_000,
      },
      {
        bot_id: "bot-b",
        bot_name: "bot-b",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 0,
        total_credit_micros: 400_000,
        cost_per_addressed_finding_micros: null,
      },
    ]);
  });

  test("existing Insights fields keep their names and values", async () => {
    const db = createMigratedTestD1();
    seedBaseFixture(db);

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE, includeRepos: true });

    expect(Object.keys(insights).sort()).toEqual(
      [
        "reviewsTotal",
        "findingsBySeverity",
        "verdictDistribution",
        "weeklyTrend",
        "dailyTrend",
        "repos",
        "findingsDistribution",
        "qualityMetrics",
        "calibration",
      ].sort(),
    );
    expect(insights.reviewsTotal).toBe(2);
    expect(insights.findingsBySeverity).toEqual([
      { severity: "must-fix", count: 1 },
      { severity: "nit", count: 1 },
    ]);
    expect(insights.verdictDistribution).toEqual([
      { verdict: "approved", count: 1 },
      { verdict: "needs fixes", count: 1 },
    ]);
    expect(insights.repos).toEqual(["Acme/Widgets", "acme/portal"]);
    expect(insights.dailyTrend.length).toBeGreaterThan(0);
    expect(insights.weeklyTrend.length).toBeGreaterThan(0);
    expect(insights.findingsDistribution).toHaveLength(31);
  });

  test("tenant isolation: another workspace's findings, rounds, usage, and credit entries are excluded", async () => {
    const db = createMigratedTestD1();
    seedBaseFixture(db);

    // Same repo names in another workspace, so isolation cannot rely on names.
    seedTenant(db, {
      workspaceId: OTHER_WORKSPACE,
      botId: "bot-other",
      targetId: "target-other",
      owner: "Acme",
      repo: "Widgets",
      repoId: 2001,
      githubAppId: 8001,
    });
    seedReview(db, {
      id: "r-other",
      targetId: "target-other",
      botId: "bot-other",
      owner: "Acme",
      repo: "Widgets",
      prNumber: 9,
      daysAgo: 1,
      verdict: "needs fixes",
    });
    seedPublication(db, { id: "pub-other", botId: "bot-other", owner: "Acme", repo: "Widgets", prNumber: 9 });
    seedFinding(db, {
      id: "f-other",
      botId: "bot-other",
      targetId: "target-other",
      owner: "Acme",
      repo: "Widgets",
      prNumber: 9,
      publicationId: "pub-other",
      state: "addressed",
      original: { mergeClass: "must-fix", category: "other-only", filePath: "other/file.ts" },
    });
    seedRound(db, {
      id: "rnd-other",
      findingRowId: "f-other",
      publicationId: "pub-other",
      disposition: "addressed",
      reason: "verified-fix",
    });
    seedUsage(db, {
      reviewId: "r-other",
      seq: 1,
      token: "tok-other",
      workspaceId: OTHER_WORKSPACE,
      daysAgo: 1,
      botId: "bot-other",
    });
    seedLot(db, "lot-other", { workspaceId: OTHER_WORKSPACE });
    seedEntry(db, {
      id: "consume-other",
      workspaceId: OTHER_WORKSPACE,
      lotId: "lot-other",
      kind: "consume",
      amountMicros: -900_000,
      reviewId: "r-other",
      seq: 1,
      executionToken: "tok-other",
    });

    const mine = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(mine.qualityMetrics.total_findings).toBe(6);
    expect(mine.qualityMetrics.verified_fix_count).toBe(1);
    expect(mine.qualityMetrics.total_credit_micros).toBe(1_000_000);
    expect(mine.qualityMetrics.top_categories.some((row) => row.category === "other-only")).toBe(false);
    expect(mine.qualityMetrics.hotspot_files.some((row) => row.file_path === "other/file.ts")).toBe(false);
    expect(mine.qualityMetrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-a", "bot-b"]);

    const theirs = await createInsightsStore(db, { kind: "workspace", workspaceId: OTHER_WORKSPACE });
    expect(theirs.qualityMetrics.total_findings).toBe(1);
    expect(theirs.qualityMetrics.addressed_count).toBe(1);
    expect(theirs.qualityMetrics.addressed_rate).toBe(1);
    expect(theirs.qualityMetrics.dismissal_rate).toBe(0);
    expect(theirs.qualityMetrics.verified_fix_count).toBe(1);
    expect(theirs.qualityMetrics.total_credit_micros).toBe(900_000);
    expect(theirs.qualityMetrics.top_categories).toEqual([{ category: "other-only", count: 1 }]);
    expect(theirs.qualityMetrics.hotspot_files).toEqual([
      { repo: "Acme/Widgets", file_path: "other/file.ts", total: 1, addressed: 1, open: 0, must_fix: 1 },
    ]);
    expect(theirs.qualityMetrics.by_bot).toEqual([
      {
        bot_id: "bot-other",
        bot_name: "bot-other",
        bot_workspace_name: "ws-other",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 1,
        total_credit_micros: 900_000,
        cost_per_addressed_finding_micros: 900_000,
      },
    ]);

    const targetA = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-a",
      workspaceId: WORKSPACE,
    });
    expect(targetA.qualityMetrics.total_findings).toBe(5);
    expect(targetA.qualityMetrics.total_credit_micros).toBe(600_000);
    expect(targetA.qualityMetrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-a"]);

    const mismatched = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-a",
      workspaceId: OTHER_WORKSPACE,
    });
    expect(mismatched.qualityMetrics).toEqual(EMPTY_QUALITY_METRICS);
  });

  test("soft-deleted targets are excluded from both workspace and target scopes", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-live",
      targetId: "target-live",
      owner: "acme",
      repo: "live",
      repoId: 3001,
      githubAppId: 9101,
    });
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-del",
      targetId: "target-del",
      owner: "acme",
      repo: "gone",
      repoId: 3002,
      githubAppId: 9102,
    });
    for (const [suffix, botId, targetId, repo] of [
      ["live", "bot-live", "target-live", "live"],
      ["del", "bot-del", "target-del", "gone"],
    ] as const) {
      seedReview(db, {
        id: `r-${suffix}`,
        targetId,
        botId,
        owner: "acme",
        repo,
        prNumber: 1,
        daysAgo: 1,
      });
      seedPublication(db, { id: `pub-${suffix}`, botId, owner: "acme", repo, prNumber: 1 });
      seedFinding(db, {
        id: `f-${suffix}`,
        botId,
        targetId,
        owner: "acme",
        repo,
        prNumber: 1,
        publicationId: `pub-${suffix}`,
        state: "addressed",
        original: { mergeClass: "must-fix", category: `cat-${suffix}`, filePath: `${suffix}.ts` },
      });
      seedRound(db, {
        id: `rnd-${suffix}`,
        findingRowId: `f-${suffix}`,
        publicationId: `pub-${suffix}`,
        disposition: "addressed",
        reason: "verified-fix",
      });
      seedUsage(db, { reviewId: `r-${suffix}`, seq: 1, token: `tok-${suffix}`, daysAgo: 1, botId });
      const amount = suffix === "live" ? 100_000 : 900_000;
      seedLot(db, `lot-${suffix}`, { grantedMicros: amount, remainingMicros: amount, sequence: suffix === "live" ? 1 : 2 });
      seedEntry(db, {
        id: `consume-${suffix}`,
        lotId: `lot-${suffix}`,
        kind: "consume",
        amountMicros: -amount,
        reviewId: `r-${suffix}`,
        seq: 1,
        executionToken: `tok-${suffix}`,
      });
    }

    db.raw.prepare("UPDATE review_targets SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 'target-del'").run();

    const workspace = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(workspace.qualityMetrics.total_findings).toBe(1);
    expect(workspace.qualityMetrics.verified_fix_count).toBe(1);
    expect(workspace.qualityMetrics.total_credit_micros).toBe(100_000);
    expect(workspace.qualityMetrics.top_categories).toEqual([{ category: "cat-live", count: 1 }]);
    expect(workspace.qualityMetrics.hotspot_files).toEqual([
      { repo: "acme/live", file_path: "live.ts", total: 1, addressed: 1, open: 0, must_fix: 1 },
    ]);
    expect(workspace.qualityMetrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-live"]);

    const deletedTarget = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-del",
      workspaceId: WORKSPACE,
    });
    expect(deletedTarget.qualityMetrics).toEqual(EMPTY_QUALITY_METRICS);

    const liveTarget = await createInsightsStore(db, {
      kind: "target",
      targetId: "target-live",
      workspaceId: WORKSPACE,
    });
    expect(liveTarget.qualityMetrics.total_findings).toBe(1);
    expect(liveTarget.qualityMetrics.total_credit_micros).toBe(100_000);
  });

  test("workspace repo filter is NOCASE and ignored by target scope", async () => {
    const db = createMigratedTestD1();
    seedBaseFixture(db);

    const filtered = await createInsightsStore(db, {
      kind: "workspace",
      workspaceId: WORKSPACE,
      repo: { owner: "acme", repo: "widgets" },
    });
    expect(filtered.qualityMetrics.total_findings).toBe(5);
    expect(filtered.qualityMetrics.total_credit_micros).toBe(600_000);
    expect(filtered.qualityMetrics.top_categories).toEqual([
      { category: "logic", count: 2 },
      { category: "uncategorized", count: 2 },
      { category: "security", count: 1 },
    ]);
    expect(filtered.qualityMetrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-a"]);

    const none = await createInsightsStore(db, {
      kind: "workspace",
      workspaceId: WORKSPACE,
      repo: { owner: "acme", repo: "does-not-exist" },
    });
    expect(none.qualityMetrics).toEqual(EMPTY_QUALITY_METRICS);

    const targetScope = { kind: "target", targetId: "target-a", workspaceId: WORKSPACE } as const;
    const unfiltered = await createInsightsStore(db, targetScope);
    const staleRepo = await createInsightsStore(db, {
      ...targetScope,
      repo: { owner: "nobody", repo: "nowhere" },
    });
    expect(staleRepo.qualityMetrics).toEqual(unfiltered.qualityMetrics);
    expect(staleRepo.qualityMetrics.total_findings).toBe(5);
  });

  test("top_categories normalizes case/whitespace, maps empty to uncategorized, and breaks ties deterministically at 10", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-cat",
      targetId: "target-cat",
      owner: "acme",
      repo: "cats",
      repoId: 4001,
      githubAppId: 9201,
    });
    seedReview(db, { id: "r-cat", targetId: "target-cat", botId: "bot-cat", owner: "acme", repo: "cats", prNumber: 1 });
    seedPublication(db, { id: "pub-cat", botId: "bot-cat", owner: "acme", repo: "cats", prNumber: 1 });

    const categories: Array<string | null | undefined> = [
      " POPULAR ",
      "Popular",
      "popular",
      "alpha",
      "alpha",
      "beta",
      "beta",
      "",
      undefined,
      "delta",
      "epsilon",
      "eta",
      "gamma",
      "iota",
      "kappa",
      "theta",
      "zeta",
    ];
    categories.forEach((category, index) => {
      seedFinding(db, {
        id: `f-cat-${index}`,
        botId: "bot-cat",
        targetId: "target-cat",
        owner: "acme",
        repo: "cats",
        prNumber: 1,
        publicationId: "pub-cat",
        original: category === undefined ? {} : { category },
      });
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.top_categories).toEqual([
      { category: "popular", count: 3 },
      { category: "alpha", count: 2 },
      { category: "beta", count: 2 },
      { category: "uncategorized", count: 2 },
      { category: "delta", count: 1 },
      { category: "epsilon", count: 1 },
      { category: "eta", count: 1 },
      { category: "gamma", count: 1 },
      { category: "iota", count: 1 },
      { category: "kappa", count: 1 },
    ]);
  });

  test("first_pass counts only round-1 reviews and rates null without round-1 samples", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-fp",
      targetId: "target-fp",
      owner: "acme",
      repo: "fp",
      repoId: 5201,
      githubAppId: 9321,
    });
    const cases: Array<{ id: string; round?: number; verdict: string }> = [
      { id: "fp-r1-ship", round: 1, verdict: "ship it" },
      { id: "fp-r1-fix", round: 1, verdict: "needs fixes" },
      { id: "fp-r2-ship", round: 2, verdict: "ship it" },
      { id: "fp-null", verdict: "ship it" },
    ];
    cases.forEach((item, index) => {
      seedReview(db, {
        id: item.id,
        targetId: "target-fp",
        botId: "bot-fp",
        owner: "acme",
        repo: "fp",
        prNumber: index + 1,
        round: item.round,
        verdict: item.verdict,
      });
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.first_pass_reviews).toBe(2);
    expect(insights.qualityMetrics.first_pass_passed).toBe(1);
    expect(insights.qualityMetrics.first_pass_rate).toBe(0.5);

    const noRoundOne = createMigratedTestD1();
    seedTenant(noRoundOne, {
      workspaceId: WORKSPACE,
      botId: "bot-fp0",
      targetId: "target-fp0",
      owner: "acme",
      repo: "fp0",
      repoId: 5202,
      githubAppId: 9322,
    });
    seedReview(noRoundOne, {
      id: "fp0-r2",
      targetId: "target-fp0",
      botId: "bot-fp0",
      owner: "acme",
      repo: "fp0",
      prNumber: 1,
      round: 2,
      verdict: "ship it",
    });
    const none = await createInsightsStore(noRoundOne, { kind: "workspace", workspaceId: WORKSPACE });
    expect(none.qualityMetrics.first_pass_reviews).toBe(0);
    expect(none.qualityMetrics.first_pass_passed).toBe(0);
    expect(none.qualityMetrics.first_pass_rate).toBeNull();

    const zeroPass = createMigratedTestD1();
    seedTenant(zeroPass, {
      workspaceId: WORKSPACE,
      botId: "bot-fpz",
      targetId: "target-fpz",
      owner: "acme",
      repo: "fpz",
      repoId: 5203,
      githubAppId: 9323,
    });
    seedReview(zeroPass, {
      id: "fpz-r1",
      targetId: "target-fpz",
      botId: "bot-fpz",
      owner: "acme",
      repo: "fpz",
      prNumber: 1,
      round: 1,
      verdict: "needs fixes",
    });
    const failed = await createInsightsStore(zeroPass, { kind: "workspace", workspaceId: WORKSPACE });
    expect(failed.qualityMetrics.first_pass_reviews).toBe(1);
    expect(failed.qualityMetrics.first_pass_passed).toBe(0);
    expect(failed.qualityMetrics.first_pass_rate).toBe(0);
  });

  test("median_fix_cycle_ms is null without addressed samples, middle for odd, half-up midpoint for even", async () => {
    const build = (durations: number[]) => {
      const db = createMigratedTestD1();
      seedTenant(db, {
        workspaceId: WORKSPACE,
        botId: "bot-med",
        targetId: "target-med",
        owner: "acme",
        repo: "med",
        repoId: 5301,
        githubAppId: 9331,
      });
      seedReview(db, { id: "r-med", targetId: "target-med", botId: "bot-med", owner: "acme", repo: "med", prNumber: 1 });
      seedPublication(db, { id: "pub-med", botId: "bot-med", owner: "acme", repo: "med", prNumber: 1 });
      durations.forEach((duration, index) => {
        seedFinding(db, {
          id: `f-med-${index}`,
          botId: "bot-med",
          targetId: "target-med",
          owner: "acme",
          repo: "med",
          prNumber: 1,
          publicationId: "pub-med",
          state: "addressed",
          original: { mergeClass: "must-fix", filePath: "src/m.ts" },
        });
        db.raw
          .prepare("UPDATE review_findings SET last_assessed_ms = created_ms + ? WHERE id = ?")
          .run(duration, `f-med-${index}`);
      });
      // Open/dismissed findings without assessments must not enter the median.
      seedFinding(db, {
        id: "f-med-open",
        botId: "bot-med",
        targetId: "target-med",
        owner: "acme",
        repo: "med",
        prNumber: 1,
        publicationId: "pub-med",
        state: "open",
        original: { mergeClass: "nit", filePath: "src/m.ts" },
      });
      return db;
    };

    const empty = await createInsightsStore(build([]), { kind: "workspace", workspaceId: WORKSPACE });
    expect(empty.qualityMetrics.median_fix_cycle_ms).toBeNull();

    const odd = await createInsightsStore(build([300, 100, 200]), { kind: "workspace", workspaceId: WORKSPACE });
    expect(odd.qualityMetrics.median_fix_cycle_ms).toBe(200);

    const even = await createInsightsStore(build([100, 200, 301, 400]), { kind: "workspace", workspaceId: WORKSPACE });
    expect(even.qualityMetrics.median_fix_cycle_ms).toBe(251);
  });

  test("median_fix_cycle_ms boundaries: zero-duration sample, null assessment exclusion, flattened groups", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-med2",
      targetId: "target-med2",
      owner: "acme",
      repo: "med2",
      repoId: 5302,
      githubAppId: 9332,
    });
    seedReview(db, {
      id: "r-med2",
      targetId: "target-med2",
      botId: "bot-med2",
      owner: "acme",
      repo: "med2",
      prNumber: 1,
    });
    seedPublication(db, { id: "pub-med2", botId: "bot-med2", owner: "acme", repo: "med2", prNumber: 1 });
    const seed = (id: string, mergeClass: string, duration: number | null) => {
      seedFinding(db, {
        id,
        botId: "bot-med2",
        targetId: "target-med2",
        owner: "acme",
        repo: "med2",
        prNumber: 1,
        publicationId: "pub-med2",
        state: "addressed",
        original: { mergeClass, filePath: "src/m.ts" },
      });
      if (duration === null) {
        db.raw.prepare("UPDATE review_findings SET last_assessed_ms = NULL WHERE id = ?").run(id);
      } else {
        db.raw.prepare("UPDATE review_findings SET last_assessed_ms = created_ms + ? WHERE id = ?").run(duration, id);
      }
    };

    seed("f-zero", "must-fix", 0);
    const single = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(single.qualityMetrics.median_fix_cycle_ms).toBe(0);

    seed("f-null-assessed", "must-fix", null);
    const excluded = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(excluded.qualityMetrics.median_fix_cycle_ms).toBe(0);

    seed("f-must", "must-fix", 100);
    seed("f-should", "should-fix", 300);
    seed("f-nit", "nit", 200);
    const flattened = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(flattened.qualityMetrics.median_fix_cycle_ms).toBe(150);
  });

  test("hotspot_files counts must-fix findings in total/addressed/open buckets", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-mf",
      targetId: "target-mf",
      owner: "acme",
      repo: "mf",
      repoId: 5401,
      githubAppId: 9341,
    });
    seedReview(db, { id: "r-mf", targetId: "target-mf", botId: "bot-mf", owner: "acme", repo: "mf", prNumber: 1 });
    seedPublication(db, { id: "pub-mf", botId: "bot-mf", owner: "acme", repo: "mf", prNumber: 1 });
    const rows: Array<{ id: string; state: "open" | "addressed" | "dismissed"; mergeClass: string }> = [
      { id: "f-mf-1", state: "addressed", mergeClass: "must-fix" },
      { id: "f-mf-2", state: "open", mergeClass: "must-fix" },
      { id: "f-mf-3", state: "dismissed", mergeClass: "must-fix" },
      { id: "f-mf-4", state: "open", mergeClass: "should-fix" },
      { id: "f-mf-5", state: "open", mergeClass: "nit" },
    ];
    for (const row of rows) {
      seedFinding(db, {
        id: row.id,
        botId: "bot-mf",
        targetId: "target-mf",
        owner: "acme",
        repo: "mf",
        prNumber: 1,
        publicationId: "pub-mf",
        state: row.state,
        original: { mergeClass: row.mergeClass, filePath: "src/mf.ts" },
      });
    }

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.hotspot_files).toEqual([
      { repo: "acme/mf", file_path: "src/mf.ts", total: 5, addressed: 1, open: 3, must_fix: 3 },
    ]);
  });

  test("hotspot_files excludes null/empty/whitespace paths and breaks ties deterministically at 10", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-hot",
      targetId: "target-hot",
      owner: "acme",
      repo: "hot",
      repoId: 5001,
      githubAppId: 9301,
    });
    seedReview(db, { id: "r-hot", targetId: "target-hot", botId: "bot-hot", owner: "acme", repo: "hot", prNumber: 1 });
    seedPublication(db, { id: "pub-hot", botId: "bot-hot", owner: "acme", repo: "hot", prNumber: 1 });

    const findings: Array<{ filePath?: string | null; state: "open" | "addressed" | "dismissed" }> = [
      { filePath: "src/a.ts", state: "open" },
      { filePath: "src/a.ts", state: "open" },
      { filePath: "src/a.ts", state: "addressed" },
      { filePath: "src/b.ts", state: "addressed" },
      { filePath: "src/b.ts", state: "dismissed" },
      { filePath: "src/c.ts", state: "open" },
      { filePath: "src/c.ts", state: "open" },
      { filePath: null, state: "open" },
      { filePath: undefined, state: "open" },
      { filePath: "", state: "open" },
      { filePath: "   ", state: "open" },
      ...Array.from({ length: 8 }, (_, index) => ({
        filePath: `src/z-${index}.ts`,
        state: "open" as const,
      })),
    ];
    findings.forEach((finding, index) => {
      seedFinding(db, {
        id: `f-hot-${index}`,
        botId: "bot-hot",
        targetId: "target-hot",
        owner: "acme",
        repo: "hot",
        prNumber: 1,
        publicationId: "pub-hot",
        state: finding.state,
        original: finding.filePath === undefined ? {} : { filePath: finding.filePath },
      });
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.hotspot_files).toEqual([
      { repo: "acme/hot", file_path: "src/a.ts", total: 3, addressed: 1, open: 2, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/b.ts", total: 2, addressed: 1, open: 0, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/c.ts", total: 2, addressed: 0, open: 2, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-0.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-1.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-2.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-3.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-4.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-5.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/hot", file_path: "src/z-6.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
    ]);
  });

  test("hotspot_files groups identical file paths in different repos separately and breaks ties by repo then path", async () => {
    const db = createMigratedTestD1();
    const repos = [
      { botId: "bot-h1", targetId: "target-h1", owner: "acme", repo: "alpha", repoId: 5101, githubAppId: 9311, count: 1 },
      { botId: "bot-h2", targetId: "target-h2", owner: "acme", repo: "beta", repoId: 5102, githubAppId: 9312, count: 2 },
      { botId: "bot-h3", targetId: "target-h3", owner: "acme", repo: "gamma", repoId: 5103, githubAppId: 9313, count: 1 },
    ];
    repos.forEach((spec, repoIndex) => {
      seedTenant(db, {
        workspaceId: WORKSPACE,
        botId: spec.botId,
        targetId: spec.targetId,
        owner: spec.owner,
        repo: spec.repo,
        repoId: spec.repoId,
        githubAppId: spec.githubAppId,
      });
      seedReview(db, {
        id: `r-h${repoIndex}`,
        targetId: spec.targetId,
        botId: spec.botId,
        owner: spec.owner,
        repo: spec.repo,
        prNumber: 1,
      });
      seedPublication(db, { id: `pub-h${repoIndex}`, botId: spec.botId, owner: spec.owner, repo: spec.repo, prNumber: 1 });
      for (let index = 0; index < spec.count; index += 1) {
        seedFinding(db, {
          id: `f-h${repoIndex}-${index}`,
          botId: spec.botId,
          targetId: spec.targetId,
          owner: spec.owner,
          repo: spec.repo,
          prNumber: 1,
          publicationId: `pub-h${repoIndex}`,
          state: index === 0 ? "open" : "addressed",
          original: { filePath: "src/index.ts" },
        });
      }
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.hotspot_files).toEqual([
      { repo: "acme/beta", file_path: "src/index.ts", total: 2, addressed: 1, open: 1, must_fix: 0 },
      { repo: "acme/alpha", file_path: "src/index.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
      { repo: "acme/gamma", file_path: "src/index.ts", total: 1, addressed: 0, open: 1, must_fix: 0 },
    ]);
  });

  test("by_bot metadata is null unless the bot is live, its workspace is live, and it is owned or shared with this workspace", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, OTHER_WORKSPACE);
    seedWorkspace(db, "ws-gone");
    const specs = [
      { botId: "bot-owned", workspaceId: WORKSPACE, scope: "owned" },
      { botId: "bot-shared", workspaceId: OTHER_WORKSPACE, scope: "shared" },
      { botId: "bot-deleted", workspaceId: WORKSPACE, scope: "owned" },
      { botId: "bot-gone-ws", workspaceId: "ws-gone", scope: "owned" },
      { botId: "bot-external", workspaceId: OTHER_WORKSPACE, scope: "owned" },
    ];
    specs.forEach((spec, index) => {
      seedTenant(db, {
        workspaceId: WORKSPACE,
        botId: spec.botId,
        targetId: `target-${spec.botId}`,
        owner: "acme",
        repo: spec.botId,
        repoId: 5200 + index,
        githubAppId: 9320 + index,
      });
      seedReview(db, {
        id: `r-${spec.botId}`,
        targetId: `target-${spec.botId}`,
        botId: spec.botId,
        owner: "acme",
        repo: spec.botId,
        prNumber: 1,
      });
      seedUsage(db, { reviewId: `r-${spec.botId}`, seq: 1, token: `tok-${spec.botId}`, botId: spec.botId });
      db.raw
        .prepare("UPDATE review_bots SET workspace_id = ?, scope = ? WHERE id = ?")
        .run(spec.workspaceId, spec.scope, spec.botId);
    });
    db.raw.prepare("UPDATE review_bots SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 'bot-deleted'").run();
    db.raw.prepare("UPDATE workspaces SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 'ws-gone'").run();

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const rows = new Map(insights.qualityMetrics.by_bot.map((row) => [row.bot_id, row]));
    expect(rows.get("bot-owned")).toMatchObject({
      bot_name: "bot-owned",
      bot_workspace_name: "Default",
      bot_scope: "owned",
    });
    expect(rows.get("bot-shared")).toMatchObject({
      bot_name: "bot-shared",
      bot_workspace_name: OTHER_WORKSPACE,
      bot_scope: "shared",
    });
    for (const id of ["bot-deleted", "bot-gone-ws", "bot-external"]) {
      expect(rows.get(id)).toMatchObject({
        bot_name: null,
        bot_workspace_name: null,
        bot_scope: null,
      });
    }
  });

  test("cost joins consume entries by (review_id, seq, workspace_id) and keeps zero-credit bots in by_bot", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-paid",
      targetId: "target-paid",
      owner: "acme",
      repo: "paid",
      repoId: 6001,
      githubAppId: 9401,
    });
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-zero",
      targetId: "target-zero",
      owner: "acme",
      repo: "zero",
      repoId: 6002,
      githubAppId: 9402,
    });
    seedReview(db, { id: "r-paid", targetId: "target-paid", botId: "bot-paid", owner: "acme", repo: "paid", prNumber: 1 });
    seedReview(db, { id: "r-zero", targetId: "target-zero", botId: "bot-zero", owner: "acme", repo: "zero", prNumber: 1 });
    seedPublication(db, { id: "pub-paid", botId: "bot-paid", owner: "acme", repo: "paid", prNumber: 1 });
    seedFinding(db, {
      id: "f-paid",
      botId: "bot-paid",
      targetId: "target-paid",
      owner: "acme",
      repo: "paid",
      prNumber: 1,
      publicationId: "pub-paid",
      state: "addressed",
      original: { mergeClass: "must-fix", category: "logic", filePath: "src/p.ts" },
    });

    // Usage row token differs from the consume entries' tokens; the join is
    // (review_id, seq, workspace_id, kind='consume'), never execution_token.
    seedUsage(db, { reviewId: "r-paid", seq: 1, token: "usage-token-paid", botId: "bot-paid" });
    seedUsage(db, { reviewId: "r-zero", seq: 1, token: "usage-token-zero", botId: "bot-zero" });
    // Usage with no bot is counted in the total cost but absent from by_bot.
    seedUsage(db, { reviewId: "r-paid", seq: 2, token: "usage-token-nobot", botId: null });

    seedLot(db, "lot-paid-1", { grantedMicros: 300_000, remainingMicros: 300_000, sequence: 1 });
    seedLot(db, "lot-paid-2", { grantedMicros: 200_000, remainingMicros: 200_000, sequence: 2 });
    seedLot(db, "lot-paid-3", { grantedMicros: 300_000, remainingMicros: 300_000, sequence: 3 });
    seedEntry(db, {
      id: "consume-paid-1",
      lotId: "lot-paid-1",
      kind: "consume",
      amountMicros: -300_000,
      reviewId: "r-paid",
      seq: 1,
      executionToken: null,
    });
    seedEntry(db, {
      id: "consume-paid-2",
      lotId: "lot-paid-2",
      kind: "consume",
      amountMicros: -200_000,
      reviewId: "r-paid",
      seq: 1,
      executionToken: "entry-token-different",
    });
    seedEntry(db, {
      id: "consume-paid-3",
      lotId: "lot-paid-3",
      kind: "consume",
      amountMicros: -300_000,
      reviewId: "r-paid",
      seq: 2,
      executionToken: null,
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.total_credit_micros).toBe(800_000);
    expect(insights.qualityMetrics.cost_per_addressed_finding_micros).toBe(800_000);
    expect(insights.qualityMetrics.by_bot).toEqual([
      {
        bot_id: "bot-paid",
        bot_name: "bot-paid",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 1,
        total_credit_micros: 500_000,
        cost_per_addressed_finding_micros: 500_000,
      },
      {
        bot_id: "bot-zero",
        bot_name: "bot-zero",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 0,
        total_credit_micros: 0,
        cost_per_addressed_finding_micros: null,
      },
    ]);
  });

  test("by_bot attributes each addressed finding to one originating bot when two bots review the same PR", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-a",
      targetId: "target-shared",
      owner: "acme",
      repo: "shared",
      repoId: 6201,
      githubAppId: 9501,
    });
    seedBot(db, "bot-b", 9502, { workspaceId: WORKSPACE });

    const seedSharedReview = (
      id: string,
      botId: string,
      prNumber: number,
      daysAgo: number,
      round: number,
      headSha: string,
    ): void =>
      seedReview(db, {
        id,
        targetId: "target-shared",
        botId,
        owner: "acme",
        repo: "shared",
        prNumber,
        daysAgo,
        round,
        headSha,
      });
    const seedAddressed = (
      id: string,
      botId: string,
      prNumber: number,
      firstSeenRound: number,
      firstSeenSha: string,
    ): void => {
      seedPublication(db, { id: `pub-${id}`, botId, owner: "acme", repo: "shared", prNumber });
      seedFinding(db, {
        id,
        botId,
        targetId: "target-shared",
        owner: "acme",
        repo: "shared",
        prNumber,
        publicationId: `pub-${id}`,
        state: "addressed",
        firstSeenRound,
        firstSeenSha,
        original: { mergeClass: "must-fix", category: "logic", filePath: "src/shared.ts" },
      });
    };

    // PR 1: round+head match beats the newer review from the other bot.
    seedSharedReview("r1-origin", "bot-a", 1, 5, 2, "sha-r1-a");
    seedSharedReview("r1-other", "bot-b", 1, 1, 3, "sha-r1-b");
    seedAddressed("f1", "bot-a", 1, 2, "sha-r1-a");
    // PR 2: round match beats head-only match.
    seedSharedReview("r2-round", "bot-b", 2, 5, 2, "sha-r2-b");
    seedSharedReview("r2-head", "bot-a", 2, 1, 3, "sha-r2-a");
    seedAddressed("f2", "bot-b", 2, 2, "sha-r2-a");
    // PR 3: head match beats a newer review matching neither.
    seedSharedReview("r3-head", "bot-a", 3, 5, 5, "sha-r3-a");
    seedSharedReview("r3-none", "bot-b", 3, 1, 6, "sha-r3-b");
    seedAddressed("f3", "bot-a", 3, 2, "sha-r3-a");
    // PR 4: neither matches, so the latest reviewed_at wins.
    seedSharedReview("r4-older", "bot-a", 4, 5, 7, "sha-r4-a");
    seedSharedReview("r4-newer", "bot-b", 4, 1, 7, "sha-r4-b");
    seedAddressed("f4", "bot-b", 4, 2, "sha-r4-none");
    // PR 5: same reviewed_at falls back to id DESC.
    seedSharedReview("r5-a", "bot-b", 5, 3, 8, "sha-r5-b");
    seedSharedReview("r5-z", "bot-a", 5, 3, 8, "sha-r5-a");
    seedAddressed("f5", "bot-a", 5, 2, "sha-r5-none");

    seedUsage(db, { reviewId: "r1-origin", seq: 1, token: "tok-r1-origin", botId: "bot-a" });
    seedUsage(db, { reviewId: "r1-other", seq: 1, token: "tok-r1-other", botId: "bot-b" });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const qm = insights.qualityMetrics;
    expect(qm.addressed_count).toBe(5);
    expect(qm.by_bot).toEqual([
      {
        bot_id: "bot-a",
        bot_name: "bot-a",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 3,
        total_credit_micros: 0,
        cost_per_addressed_finding_micros: 0,
      },
      {
        bot_id: "bot-b",
        bot_name: "bot-b",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 2,
        total_credit_micros: 0,
        cost_per_addressed_finding_micros: 0,
      },
    ]);
    expect(qm.by_bot.reduce((sum, row) => sum + row.addressed_findings, 0)).toBe(qm.addressed_count);
  });

  test("by_bot orders by total_credit_micros DESC then bot_id ASC and limits to 10", async () => {
    const db = createMigratedTestD1();
    seedLot(db, "lot-shared", { grantedMicros: 100_000_000, remainingMicros: 100_000_000, sequence: 1 });

    const botSpecs = [
      ...Array.from({ length: 8 }, (_, index) => ({
        botId: `bot-0${index + 1}`,
        total: (8 - index) * 1_000,
      })),
      { botId: "bot-tie-b", total: 100 },
      { botId: "bot-tie-a", total: 100 },
      { botId: "bot-zero", total: 0 },
    ];

    botSpecs.forEach((spec, index) => {
      seedTenant(db, {
        workspaceId: WORKSPACE,
        botId: spec.botId,
        targetId: `target-${spec.botId}`,
        owner: "acme",
        repo: spec.botId,
        repoId: 7000 + index,
        githubAppId: 9500 + index,
      });
      seedReview(db, {
        id: `r-${spec.botId}-1`,
        targetId: `target-${spec.botId}`,
        botId: spec.botId,
        owner: "acme",
        repo: spec.botId,
        prNumber: 1,
      });
      seedUsage(db, { reviewId: `r-${spec.botId}-1`, seq: 1, token: `tok-${spec.botId}-1`, botId: spec.botId });
      if (spec.total > 0) {
        seedEntry(db, {
          id: `consume-${spec.botId}`,
          lotId: "lot-shared",
          kind: "consume",
          amountMicros: -spec.total,
          reviewId: `r-${spec.botId}-1`,
          seq: 1,
          executionToken: `tok-${spec.botId}-1`,
        });
      }
    });

    // bot-01 gets a second execution of the same review (distinct reviews stays 1)
    // and a second review (distinct reviews becomes 2).
    seedUsage(db, { reviewId: "r-bot-01-1", seq: 2, token: "tok-bot-01-2", botId: "bot-01" });
    seedReview(db, {
      id: "r-bot-01-2",
      targetId: "target-bot-01",
      botId: "bot-01",
      owner: "acme",
      repo: "bot-01",
      prNumber: 2,
    });
    seedUsage(db, { reviewId: "r-bot-01-2", seq: 1, token: "tok-bot-01-3", botId: "bot-01" });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(insights.qualityMetrics.by_bot.map((row) => row.bot_id)).toEqual([
      "bot-01",
      "bot-02",
      "bot-03",
      "bot-04",
      "bot-05",
      "bot-06",
      "bot-07",
      "bot-08",
      "bot-tie-a",
      "bot-tie-b",
    ]);
    expect(insights.qualityMetrics.by_bot[0]).toEqual({
      bot_id: "bot-01",
      bot_name: "bot-01",
      bot_workspace_name: "Default",
      bot_scope: "owned",
      reviews: 2,
      addressed_findings: 0,
      total_credit_micros: 8_000,
      cost_per_addressed_finding_micros: null,
    });
  });

  test("windowDays excludes old rows and clamps to 90", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-win",
      targetId: "target-win",
      owner: "acme",
      repo: "win",
      repoId: 8001,
      githubAppId: 9601,
    });
    seedLot(db, "lot-win", { grantedMicros: 1_000_000, remainingMicros: 1_000_000, sequence: 1 });

    const rows = [
      { suffix: "recent", daysAgo: 1, amount: -100_000 },
      { suffix: "mid", daysAgo: 50, amount: -200_000 },
      { suffix: "old", daysAgo: 100, amount: -400_000 },
    ];
    for (const row of rows) {
      seedReview(db, {
        id: `r-${row.suffix}`,
        targetId: "target-win",
        botId: "bot-win",
        owner: "acme",
        repo: "win",
        prNumber: rows.indexOf(row) + 1,
        daysAgo: row.daysAgo,
      });
      seedPublication(db, {
        id: `pub-${row.suffix}`,
        botId: "bot-win",
        owner: "acme",
        repo: "win",
        prNumber: rows.indexOf(row) + 1,
      });
      seedFinding(db, {
        id: `f-${row.suffix}`,
        botId: "bot-win",
        targetId: "target-win",
        owner: "acme",
        repo: "win",
        prNumber: rows.indexOf(row) + 1,
        publicationId: `pub-${row.suffix}`,
        state: row.suffix === "recent" ? "addressed" : "open",
        daysAgo: row.daysAgo,
        original: { mergeClass: "must-fix", category: "logic", filePath: `${row.suffix}.ts` },
      });
      seedRound(db, {
        id: `rnd-${row.suffix}`,
        findingRowId: `f-${row.suffix}`,
        publicationId: `pub-${row.suffix}`,
        disposition: row.suffix === "recent" ? "addressed" : "unverifiable",
        reason: row.suffix === "recent" ? "verified-fix" : "stale-head",
        daysAgo: row.daysAgo,
      });
      seedUsage(db, {
        reviewId: `r-${row.suffix}`,
        seq: 1,
        token: `tok-${row.suffix}`,
        daysAgo: row.daysAgo,
        botId: "bot-win",
      });
      seedEntry(db, {
        id: `consume-${row.suffix}`,
        lotId: "lot-win",
        kind: "consume",
        amountMicros: row.amount,
        reviewId: `r-${row.suffix}`,
        seq: 1,
        executionToken: `tok-${row.suffix}`,
        daysAgo: row.daysAgo,
      });
    }
    // An old round on a recent finding: the round window is rfr.created_ms.
    seedPublication(db, { id: "pub-recent-old-round", botId: "bot-win", owner: "acme", repo: "win", prNumber: 1 });
    seedRound(db, {
      id: "rnd-recent-old",
      findingRowId: "f-recent",
      publicationId: "pub-recent-old-round",
      disposition: "addressed",
      reason: "verified-fix",
      daysAgo: 50,
    });

    const d30 = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(d30.qualityMetrics.total_findings).toBe(1);
    expect(d30.qualityMetrics.addressed_count).toBe(1);
    expect(d30.qualityMetrics.verified_fix_count).toBe(1);
    expect(d30.qualityMetrics.unverifiable_count).toBe(0);
    expect(d30.qualityMetrics.total_credit_micros).toBe(100_000);
    expect(d30.qualityMetrics.by_bot).toHaveLength(1);
    expect(d30.qualityMetrics.by_bot[0]!.reviews).toBe(1);

    const d90 = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE, windowDays: 90 });
    expect(d90.qualityMetrics.total_findings).toBe(2);
    expect(d90.qualityMetrics.verified_fix_count).toBe(2);
    expect(d90.qualityMetrics.unverifiable_count).toBe(1);
    expect(d90.qualityMetrics.total_credit_micros).toBe(300_000);
    expect(d90.qualityMetrics.by_bot[0]!.reviews).toBe(2);

    const clamped = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE, windowDays: 200 });
    expect(clamped.qualityMetrics).toEqual(d90.qualityMetrics);
  });

  test("credit spend with zero addressed findings yields null cost_per_addressed_finding_micros", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-spend",
      targetId: "target-spend",
      owner: "acme",
      repo: "spend",
      repoId: 6101,
      githubAppId: 9411,
    });
    seedReview(db, {
      id: "r-spend",
      targetId: "target-spend",
      botId: "bot-spend",
      owner: "acme",
      repo: "spend",
      prNumber: 1,
    });
    seedPublication(db, { id: "pub-spend", botId: "bot-spend", owner: "acme", repo: "spend", prNumber: 1 });
    seedFinding(db, {
      id: "f-spend",
      botId: "bot-spend",
      targetId: "target-spend",
      owner: "acme",
      repo: "spend",
      prNumber: 1,
      publicationId: "pub-spend",
      state: "open",
      original: { mergeClass: "must-fix", category: "logic", filePath: "src/s.ts" },
    });
    seedUsage(db, { reviewId: "r-spend", seq: 1, token: "tok-spend", botId: "bot-spend" });
    seedLot(db, "lot-spend", { grantedMicros: 500_000, remainingMicros: 500_000, sequence: 1 });
    seedEntry(db, {
      id: "consume-spend",
      lotId: "lot-spend",
      kind: "consume",
      amountMicros: -500_000,
      reviewId: "r-spend",
      seq: 1,
      executionToken: "tok-spend",
    });

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const qm = insights.qualityMetrics;
    expect(qm.addressed_count).toBe(0);
    expect(qm.total_credit_micros).toBe(500_000);
    expect(qm.cost_per_addressed_finding_micros).toBeNull();
    expect(qm.by_bot).toEqual([
      {
        bot_id: "bot-spend",
        bot_name: "bot-spend",
        bot_workspace_name: "Default",
        bot_scope: "owned",
        reviews: 1,
        addressed_findings: 0,
        total_credit_micros: 500_000,
        cost_per_addressed_finding_micros: null,
      },
    ]);
  });

  test("consume entries whose created_at falls outside the clamped window are excluded", async () => {
    const db = createMigratedTestD1();
    seedTenant(db, {
      workspaceId: WORKSPACE,
      botId: "bot-ledger",
      targetId: "target-ledger",
      owner: "acme",
      repo: "ledger",
      repoId: 8101,
      githubAppId: 9611,
    });
    seedReview(db, {
      id: "r-ledger",
      targetId: "target-ledger",
      botId: "bot-ledger",
      owner: "acme",
      repo: "ledger",
      prNumber: 1,
      daysAgo: 1,
    });
    // Usage is in-window for every window; only each entry's created_at decides.
    seedUsage(db, { reviewId: "r-ledger", seq: 1, token: "tok-ledger", daysAgo: 1, botId: "bot-ledger" });
    seedLot(db, "lot-ledger", { grantedMicros: 1_000_000, remainingMicros: 1_000_000, sequence: 1 });
    seedEntry(db, {
      id: "consume-recent",
      lotId: "lot-ledger",
      kind: "consume",
      amountMicros: -100_000,
      reviewId: "r-ledger",
      seq: 1,
      executionToken: "tok-ledger-recent",
      daysAgo: 1,
    });
    seedEntry(db, {
      id: "consume-40d",
      lotId: "lot-ledger",
      kind: "consume",
      amountMicros: -200_000,
      reviewId: "r-ledger",
      seq: 1,
      executionToken: "tok-ledger-40d",
      daysAgo: 40,
    });
    seedEntry(db, {
      id: "consume-100d",
      lotId: "lot-ledger",
      kind: "consume",
      amountMicros: -400_000,
      reviewId: "r-ledger",
      seq: 1,
      executionToken: "tok-ledger-100d",
      daysAgo: 100,
    });

    const d30 = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    expect(d30.qualityMetrics.total_credit_micros).toBe(100_000);
    expect(d30.qualityMetrics.by_bot[0]!.total_credit_micros).toBe(100_000);

    const d90 = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE, windowDays: 90 });
    expect(d90.qualityMetrics.total_credit_micros).toBe(300_000);
    expect(d90.qualityMetrics.by_bot[0]!.total_credit_micros).toBe(300_000);
  });

  test("qualityMetrics contains zero internal RP keys anywhere in its payload", async () => {
    const db = createMigratedTestD1();
    seedBaseFixture(db);

    const insights = await createInsightsStore(db, { kind: "workspace", workspaceId: WORKSPACE });
    const keys = collectKeys(insights.qualityMetrics);

    expect(keys.filter((key) => /rp/i.test(key))).toEqual([]);
    expect(JSON.stringify(insights.qualityMetrics)).not.toMatch(/"rp|_rp|rp_/i);
  });

  test("workspace-scope SQL and bind counts are constant regardless of target count", async () => {
    const captureFor = async (targets: number): Promise<CapturedStatement[]> => {
      const db = createMigratedTestD1();
      for (let index = 0; index < targets; index += 1) {
        seedTenant(db, {
          workspaceId: WORKSPACE,
          botId: `bot-${index}`,
          targetId: `target-${index}`,
          owner: "acme",
          repo: `repo-${index}`,
          repoId: 9000 + index,
          githubAppId: 9700 + index,
        });
      }
      const { d1, captured } = captureD1(db);
      await createInsightsStore(d1, { kind: "workspace", workspaceId: WORKSPACE, includeRepos: true });
      return captured;
    };

    const one = await captureFor(1);
    const three = await captureFor(3);

    expect(three.map((stmt) => stmt.sql)).toEqual(one.map((stmt) => stmt.sql));
    expect(three.map((stmt) => stmt.binds.length)).toEqual(one.map((stmt) => stmt.binds.length));
    for (const stmt of three) {
      expect(stmt.binds.length).toBeLessThanOrEqual(100);
    }
  });

  test("EXPLAIN QUERY PLAN: every new statement uses indexes and never scans the ledger/finding tables", async () => {
    const db = createMigratedTestD1();
    seedBaseFixture(db);

    const forbiddenScan =
      /\bSCAN\s+(?:billing_credit_entries|usage_events|review_findings|review_finding_rounds|reviews|review_targets|e|u|rf|rfr|r|r2|t|rt|f)\b/i;
    const newTableMarkers = ["review_findings", "review_finding_rounds", "billing_credit_entries", "usage_events"];

    for (const opts of [
      { kind: "workspace", workspaceId: WORKSPACE, repo: { owner: "acme", repo: "widgets" } } as const,
      { kind: "target", targetId: "target-a", workspaceId: WORKSPACE } as const,
    ]) {
      const { d1, captured } = captureD1(db);
      await createInsightsStore(d1, opts);
      const newStatements = captured.filter((stmt) => newTableMarkers.some((marker) => stmt.sql.includes(marker)));
      expect(newStatements).toHaveLength(6);

      for (const stmt of newStatements) {
        const binds = stmt.binds as Array<string | number | null>;
        const plan = (db.raw.query(`EXPLAIN QUERY PLAN ${stmt.sql}`).all(...binds) as Array<{ detail: string }>)
          .map((row) => row.detail)
          .join("\n");
        expect(plan, stmt.sql).toMatch(/\bSEARCH\b/);
        expect(plan, stmt.sql).not.toMatch(forbiddenScan);
        if (stmt.sql.includes("billing_credit_entries")) {
          expect(plan, stmt.sql).toContain("billing_credit_entries_workspace_recent");
        }
      }
    }
  });
});
