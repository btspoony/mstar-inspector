import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { QualityMetrics } from "../../src/dashboard/insights-store";
import type { Env } from "../../src/worker/env";
import { reviewedAt } from "../helpers/insights-dates";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "quality", "metrics", "route", "32-bytes!"].join("-");
const DAY_MS = 86_400_000;

const msAgo = (days: number): number => Date.now() - days * DAY_MS;
const isoAgo = (days: number): string => new Date(msAgo(days)).toISOString();

const EMPTY_BY_MERGE_CLASS: QualityMetrics["by_merge_class"] = {
  "must-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
  "should-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
  "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
  nit: { total: 0, addressed: 0, dismissed: 0, open: 0 },
};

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
  by_merge_class: EMPTY_BY_MERGE_CLASS,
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

const INSIGHTS_KEYS = [
  "window_days",
  "reviews_total",
  "findings_by_severity",
  "verdict_distribution",
  "weekly_trend",
  "daily_trend",
  "findings_distribution",
  "repos",
  "quality_metrics",
  "calibration",
].sort();

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DB: db,
  } as unknown as Env;
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedWorkspace(db: TestD1, id: string, login: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    id,
    id,
    "2026-10-01T00:00:00.000Z",
  );
  const userId = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    userId,
    login,
    "2026-10-01T00:00:00.000Z",
  );
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
    id,
    userId,
    "2026-10-01T00:00:00.000Z",
  );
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
    verdict: string;
  },
): void {
  seed(
    db,
    `INSERT INTO reviews
       (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict,
        summary_md, envelope, app_id, target_id, bot_id)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, 's', '{}', ?, ?, ?)`,
    opts.id,
    opts.owner,
    opts.repo,
    opts.prNumber,
    `sha-${opts.id}`,
    reviewedAt(1),
    opts.verdict,
    opts.botId,
    opts.targetId,
    opts.botId,
  );
}

function seedLegacyFinding(db: TestD1, id: string, reviewId: string, severity: string): void {
  seed(
    db,
    `INSERT INTO findings (id, review_id, severity, category, title, body, fingerprint)
     VALUES (?, ?, ?, 'logic', 't', 'b', NULL)`,
    id,
    reviewId,
    severity,
  );
}

function seedPublication(
  db: TestD1,
  opts: { id: string; botId: string; owner: string; repo: string; prNumber: number },
): void {
  const now = Date.now();
  seed(
    db,
    `INSERT INTO review_publications
       (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
        payload_json, created_ms, updated_ms, recovery_state)
     VALUES (?, ?, 123, ?, ?, ?, ?, 'review', 'applied', '{}', ?, ?, 'done')`,
    opts.id,
    opts.botId,
    opts.owner,
    opts.repo,
    opts.prNumber,
    `sha-${opts.id}`,
    now,
    now,
  );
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
    state: "open" | "addressed" | "dismissed";
    original: Record<string, unknown>;
  },
): void {
  const createdMs = msAgo(1);
  seed(
    db,
    `INSERT INTO review_findings
       (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
        first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
        first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
     VALUES (?, ?, 123, ?, ?, ?, ?, ?, ?, ?, 'sha', 'sha', 1, 1, ?, ?, ?, ?)`,
    opts.id,
    opts.botId,
    opts.owner,
    opts.repo,
    opts.prNumber,
    opts.id,
    JSON.stringify(opts.original),
    opts.publicationId,
    opts.publicationId,
    opts.state,
    createdMs,
    createdMs,
    opts.targetId,
  );
}

function seedRound(
  db: TestD1,
  opts: { id: string; findingRowId: string; publicationId: string; disposition: string; reason: string },
): void {
  seed(
    db,
    `INSERT INTO review_finding_rounds
       (id, finding_row_id, publication_id, head_sha, round, assessment_json, created_ms)
     VALUES (?, ?, ?, ?, 2, ?, ?)`,
    opts.id,
    opts.findingRowId,
    opts.publicationId,
    `sha-${opts.id}`,
    JSON.stringify({ disposition: opts.disposition, reason: opts.reason }),
    msAgo(1),
  );
}

function seedUsage(
  db: TestD1,
  opts: { reviewId: string; seq: number; token: string; workspaceId: string; botId: string },
): void {
  seed(
    db,
    `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, bot_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    opts.reviewId,
    opts.seq,
    opts.token,
    opts.workspaceId,
    isoAgo(1),
    opts.botId,
  );
}

function seedLot(db: TestD1, id: string, workspaceId: string, grantedMicros: number): void {
  seed(
    db,
    `INSERT INTO billing_credit_lots
       (id, workspace_id, source, granted_micros, remaining_micros, expires_at,
        sequence, catalog_version_id, source_ref, created_at)
     VALUES (?, ?, 'free', ?, ?, NULL, 1, NULL, NULL, '2026-01-01T00:00:00.000Z')`,
    id,
    workspaceId,
    grantedMicros,
    grantedMicros,
  );
}

function seedConsume(
  db: TestD1,
  opts: {
    id: string;
    workspaceId: string;
    lotId: string;
    amountMicros: number;
    reviewId: string;
    seq: number;
    executionToken: string;
  },
): void {
  seed(
    db,
    `INSERT INTO billing_credit_entries
       (id, workspace_id, lot_id, kind, amount_micros, review_id, seq,
        execution_token, catalog_version_id, created_at)
     VALUES (?, ?, ?, 'consume', ?, ?, ?, ?, NULL, '${isoAgo(1)}')`,
    opts.id,
    opts.workspaceId,
    opts.lotId,
    opts.amountMicros,
    opts.reviewId,
    opts.seq,
    opts.executionToken,
  );
}

async function get(db: TestD1, path: string, login: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${path}`, {
      headers: {
        Accept: "application/json",
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
    }),
    withSpaAssets(envFor(db)),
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

/**
 * Two live targets in ws-alpha (Acme/Widgets -> bot-a, acme/portal -> bot-b),
 * one same-named repository in ws-beta (Acme/Widgets -> bot-x), and an empty
 * workspace ws-empty. Deterministic rows:
 * - ws-alpha findings: f-a1 addressed (must-fix, logic, src/a.ts),
 *   f-a2 open (nit, style, src/a.ts), f-b1 dismissed (should-fix, logic, src/b.ts)
 * - ws-beta finding: f-foreign addressed (must-fix, foreign-only, src/foreign.ts)
 * - rechecks: verified-fix, stale-head, non-fix-dismissal
 * - consume entries: 600_000 + 400_000 in ws-alpha, 900_000 in ws-beta
 */
function fixture(): { db: TestD1; widgets: string; portal: string; foreign: string } {
  const db = createMigratedTestD1();
  seedWorkspace(db, "ws-alpha", "dana");
  seedWorkspace(db, "ws-beta", "olga");
  seedWorkspace(db, "ws-empty", "erin");
  seedBot(db, "bot-a", 9301, { workspaceId: "ws-alpha" });
  seedBot(db, "bot-b", 9302, { workspaceId: "ws-alpha" });
  seedBot(db, "bot-x", 9303, { workspaceId: "ws-beta" });

  const widgets = seedTarget(db, "bot-a", {
    id: "t-widgets",
    workspaceId: "ws-alpha",
    repoOwner: "Acme",
    repoName: "Widgets",
    repoId: 3001,
  });
  const portal = seedTarget(db, "bot-b", {
    id: "t-portal",
    workspaceId: "ws-alpha",
    repoOwner: "acme",
    repoName: "portal",
    repoId: 3002,
  });
  const foreign = seedTarget(db, "bot-x", {
    id: "t-foreign",
    workspaceId: "ws-beta",
    repoOwner: "Acme",
    repoName: "Widgets",
    repoId: 3003,
  });

  seedReview(db, {
    id: "r-widgets",
    targetId: widgets,
    botId: "bot-a",
    owner: "Acme",
    repo: "Widgets",
    prNumber: 1,
    verdict: "approved",
  });
  seedReview(db, {
    id: "r-portal",
    targetId: portal,
    botId: "bot-b",
    owner: "acme",
    repo: "portal",
    prNumber: 2,
    verdict: "needs fixes",
  });
  seedReview(db, {
    id: "r-foreign",
    targetId: foreign,
    botId: "bot-x",
    owner: "Acme",
    repo: "Widgets",
    prNumber: 9,
    verdict: "needs fixes",
  });
  seedLegacyFinding(db, "legacy-widgets", "r-widgets", "must-fix");

  seedPublication(db, { id: "pub-widgets", botId: "bot-a", owner: "Acme", repo: "Widgets", prNumber: 1 });
  seedPublication(db, { id: "pub-widgets-extra", botId: "bot-a", owner: "Acme", repo: "Widgets", prNumber: 1 });
  seedPublication(db, { id: "pub-portal", botId: "bot-b", owner: "acme", repo: "portal", prNumber: 2 });
  seedPublication(db, { id: "pub-foreign", botId: "bot-x", owner: "Acme", repo: "Widgets", prNumber: 9 });

  const widgetFinding = {
    botId: "bot-a",
    targetId: widgets,
    owner: "Acme",
    repo: "Widgets",
    prNumber: 1,
    publicationId: "pub-widgets",
  };
  seedFinding(db, {
    ...widgetFinding,
    id: "f-a1",
    state: "addressed",
    original: { mergeClass: "must-fix", category: "logic", filePath: "src/a.ts" },
  });
  seedFinding(db, {
    ...widgetFinding,
    id: "f-a2",
    state: "open",
    original: { mergeClass: "nit", category: "style", filePath: "src/a.ts" },
  });
  seedFinding(db, {
    id: "f-b1",
    botId: "bot-b",
    targetId: portal,
    owner: "acme",
    repo: "portal",
    prNumber: 2,
    publicationId: "pub-portal",
    state: "dismissed",
    original: { mergeClass: "should-fix", category: "logic", filePath: "src/b.ts" },
  });
  seedFinding(db, {
    id: "f-foreign",
    botId: "bot-x",
    targetId: foreign,
    owner: "Acme",
    repo: "Widgets",
    prNumber: 9,
    publicationId: "pub-foreign",
    state: "addressed",
    original: { mergeClass: "must-fix", category: "foreign-only", filePath: "src/foreign.ts" },
  });

  seedRound(db, {
    id: "rnd-a1",
    findingRowId: "f-a1",
    publicationId: "pub-widgets-extra",
    disposition: "addressed",
    reason: "verified-fix",
  });
  seedRound(db, {
    id: "rnd-a2",
    findingRowId: "f-a2",
    publicationId: "pub-widgets-extra",
    disposition: "unverifiable",
    reason: "stale-head",
  });
  seedRound(db, {
    id: "rnd-b1",
    findingRowId: "f-b1",
    publicationId: "pub-portal",
    disposition: "dismissed",
    reason: "non-fix-dismissal",
  });
  seedRound(db, {
    id: "rnd-foreign",
    findingRowId: "f-foreign",
    publicationId: "pub-foreign",
    disposition: "addressed",
    reason: "verified-fix",
  });

  seedUsage(db, { reviewId: "r-widgets", seq: 1, token: "tok-widgets", workspaceId: "ws-alpha", botId: "bot-a" });
  seedUsage(db, { reviewId: "r-portal", seq: 1, token: "tok-portal", workspaceId: "ws-alpha", botId: "bot-b" });
  seedUsage(db, { reviewId: "r-foreign", seq: 1, token: "tok-foreign", workspaceId: "ws-beta", botId: "bot-x" });

  seedLot(db, "lot-alpha", "ws-alpha", 1_000_000);
  seedLot(db, "lot-beta", "ws-beta", 900_000);
  seedConsume(db, {
    id: "consume-widgets",
    workspaceId: "ws-alpha",
    lotId: "lot-alpha",
    amountMicros: -600_000,
    reviewId: "r-widgets",
    seq: 1,
    executionToken: "tok-widgets",
  });
  seedConsume(db, {
    id: "consume-portal",
    workspaceId: "ws-alpha",
    lotId: "lot-alpha",
    amountMicros: -400_000,
    reviewId: "r-portal",
    seq: 1,
    executionToken: "tok-portal",
  });
  seedConsume(db, {
    id: "consume-foreign",
    workspaceId: "ws-beta",
    lotId: "lot-beta",
    amountMicros: -900_000,
    reviewId: "r-foreign",
    seq: 1,
    executionToken: "tok-foreign",
  });

  return { db, widgets, portal, foreign };
}

type SummaryBody = Record<string, unknown> & {
  quality_metrics: QualityMetrics;
  window_days: number;
  reviews_total: number;
  findings_by_severity: Array<{ severity: string; count: number }>;
  verdict_distribution: Array<{ verdict: string; count: number }>;
  weekly_trend: unknown[];
  daily_trend: unknown[];
  findings_distribution: unknown[];
  repos: string[];
};

describe("GET /dashboard/<ref>/api/insights/summary quality_metrics (workspace scope)", () => {
  test("an empty workspace returns 200 with the full zero-filled quality_metrics shape", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-empty/api/insights/summary", "erin");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody;
    expect(Object.keys(body).sort()).toEqual(INSIGHTS_KEYS);
    expect(body.window_days).toBe(30);
    expect(body.reviews_total).toBe(0);
    expect(body.findings_by_severity).toEqual([]);
    expect(body.verdict_distribution).toEqual([]);
    expect(body.weekly_trend).toEqual([]);
    expect(body.repos).toEqual([]);
    expect(body.quality_metrics).toEqual(EMPTY_QUALITY_METRICS);
  });

  test("a populated workspace returns additive quality_metrics beside unchanged existing fields", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-alpha/api/insights/summary", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody;
    expect(Object.keys(body).sort()).toEqual(INSIGHTS_KEYS);
    expect(body.window_days).toBe(30);
    expect(body.reviews_total).toBe(2);
    expect(body.findings_by_severity).toEqual([{ severity: "must-fix", count: 1 }]);
    expect(body.verdict_distribution).toEqual([
      { verdict: "approved", count: 1 },
      { verdict: "needs fixes", count: 1 },
    ]);
    expect(body.weekly_trend.length).toBeGreaterThan(0);
    expect(body.daily_trend).toHaveLength(31);
    expect(body.findings_distribution).toHaveLength(31);
    expect(body.repos).toEqual([]);
    expect(body.quality_metrics).toEqual({
      total_findings: 3,
      addressed_count: 1,
      dismissed_count: 1,
      open_count: 1,
      addressed_rate: 1 / 3,
      dismissal_rate: 1 / 3,
      first_pass_rate: null,
      first_pass_reviews: 0,
      first_pass_passed: 0,
      median_fix_cycle_ms: null,
      by_merge_class: {
        "must-fix": { total: 1, addressed: 1, dismissed: 0, open: 0 },
        "should-fix": { total: 1, addressed: 0, dismissed: 1, open: 0 },
        "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        nit: { total: 1, addressed: 0, dismissed: 0, open: 1 },
      },
      verified_fix_count: 1,
      non_fix_dismissal_count: 1,
      unverifiable_count: 1,
      unverifiable_by_reason: { "stale-head": 1 },
      top_categories: [
        { category: "logic", count: 2 },
        { category: "style", count: 1 },
      ],
      hotspot_files: [
        { repo: "Acme/Widgets", file_path: "src/a.ts", total: 2, addressed: 1, open: 1, must_fix: 1 },
        { repo: "acme/portal", file_path: "src/b.ts", total: 1, addressed: 0, open: 0, must_fix: 0 },
      ],
      total_credit_micros: 1_000_000,
      cost_per_addressed_finding_micros: 1_000_000,
      by_bot: [
        {
          bot_id: "bot-a",
          bot_name: "bot-a",
          bot_workspace_name: "ws-alpha",
          bot_scope: "owned",
          reviews: 1,
          addressed_findings: 1,
          total_credit_micros: 600_000,
          cost_per_addressed_finding_micros: 600_000,
        },
        {
          bot_id: "bot-b",
          bot_name: "bot-b",
          bot_workspace_name: "ws-alpha",
          bot_scope: "owned",
          reviews: 1,
          addressed_findings: 0,
          total_credit_micros: 400_000,
          cost_per_addressed_finding_micros: null,
        },
      ],
      feedback_summary: {
        total_feedback: 0,
        helpful_count: 0,
        false_positive_count: 0,
        intentional_count: 0,
        noisy_style_count: 0,
        precision_rate: null,
        top_false_positive_categories: [],
      },
    });
  });

  test("the workspace repo= filter narrows quality_metrics to the selected live target", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-alpha/api/insights/summary?repo=acme/portal", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody & { repo: string };
    expect(body.repo).toBe("acme/portal");
    expect(body.reviews_total).toBe(1);
    expect(body.verdict_distribution).toEqual([{ verdict: "needs fixes", count: 1 }]);
    expect(body.quality_metrics).toEqual({
      total_findings: 1,
      addressed_count: 0,
      dismissed_count: 1,
      open_count: 0,
      addressed_rate: 0,
      dismissal_rate: 1,
      first_pass_rate: null,
      first_pass_reviews: 0,
      first_pass_passed: 0,
      median_fix_cycle_ms: null,
      by_merge_class: {
        "must-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        "should-fix": { total: 1, addressed: 0, dismissed: 1, open: 0 },
        "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        nit: { total: 0, addressed: 0, dismissed: 0, open: 0 },
      },
      verified_fix_count: 0,
      non_fix_dismissal_count: 1,
      unverifiable_count: 0,
      unverifiable_by_reason: {},
      top_categories: [{ category: "logic", count: 1 }],
      hotspot_files: [{ repo: "acme/portal", file_path: "src/b.ts", total: 1, addressed: 0, open: 0, must_fix: 0 }],
      total_credit_micros: 400_000,
      cost_per_addressed_finding_micros: null,
      by_bot: [
        {
          bot_id: "bot-b",
          bot_name: "bot-b",
          bot_workspace_name: "ws-alpha",
          bot_scope: "owned",
          reviews: 1,
          addressed_findings: 0,
          total_credit_micros: 400_000,
          cost_per_addressed_finding_micros: null,
        },
      ],
      feedback_summary: {
        total_feedback: 0,
        helpful_count: 0,
        false_positive_count: 0,
        intentional_count: 0,
        noisy_style_count: 0,
        precision_rate: null,
        top_false_positive_categories: [],
      },
    });
  });

  test("the workspace repo= filter matches the live target identity case-insensitively", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-alpha/api/insights/summary?repo=ACME/WIDGETS", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody & { repo: string };
    expect(body.repo).toBe("ACME/WIDGETS");
    expect(body.reviews_total).toBe(1);
    expect(body.quality_metrics.total_findings).toBe(2);
    expect(body.quality_metrics.addressed_count).toBe(1);
    expect(body.quality_metrics.open_count).toBe(1);
    expect(body.quality_metrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-a"]);
  });
});

describe("GET /dashboard/<ref>/api/targets/:targetId/insights/summary quality_metrics (target scope)", () => {
  test("returns additive quality_metrics and keeps every existing response key", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-alpha/api/targets/t-widgets/insights/summary?include=repos", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody;
    expect(Object.keys(body).sort()).toEqual(INSIGHTS_KEYS);
    expect(body.window_days).toBe(30);
    expect(body.reviews_total).toBe(1);
    expect(body.findings_by_severity).toEqual([{ severity: "must-fix", count: 1 }]);
    expect(body.verdict_distribution).toEqual([{ verdict: "approved", count: 1 }]);
    expect(body.weekly_trend.length).toBeGreaterThan(0);
    expect(body.daily_trend).toHaveLength(31);
    expect(body.findings_distribution).toHaveLength(31);
    expect(body.repos).toEqual(["Acme/Widgets"]);
    expect(body.quality_metrics).toEqual({
      total_findings: 2,
      addressed_count: 1,
      dismissed_count: 0,
      open_count: 1,
      addressed_rate: 0.5,
      dismissal_rate: 0,
      first_pass_rate: null,
      first_pass_reviews: 0,
      first_pass_passed: 0,
      median_fix_cycle_ms: null,
      by_merge_class: {
        "must-fix": { total: 1, addressed: 1, dismissed: 0, open: 0 },
        "should-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        nit: { total: 1, addressed: 0, dismissed: 0, open: 1 },
      },
      verified_fix_count: 1,
      non_fix_dismissal_count: 0,
      unverifiable_count: 1,
      unverifiable_by_reason: { "stale-head": 1 },
      top_categories: [
        { category: "logic", count: 1 },
        { category: "style", count: 1 },
      ],
      hotspot_files: [{ repo: "Acme/Widgets", file_path: "src/a.ts", total: 2, addressed: 1, open: 1, must_fix: 1 }],
      total_credit_micros: 600_000,
      cost_per_addressed_finding_micros: 600_000,
      by_bot: [
        {
          bot_id: "bot-a",
          bot_name: "bot-a",
          bot_workspace_name: "ws-alpha",
          bot_scope: "owned",
          reviews: 1,
          addressed_findings: 1,
          total_credit_micros: 600_000,
          cost_per_addressed_finding_micros: 600_000,
        },
      ],
      feedback_summary: {
        total_feedback: 0,
        helpful_count: 0,
        false_positive_count: 0,
        intentional_count: 0,
        noisy_style_count: 0,
        precision_rate: null,
        top_false_positive_categories: [],
      },
    });
  });

  test("target scope ignores repo= and never echoes it", async () => {
    const { db } = fixture();
    const res = await get(db, "ws-alpha/api/targets/t-widgets/insights/summary?repo=acme/portal", "dana");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody;
    expect("repo" in body).toBe(false);
    expect(body.quality_metrics.total_findings).toBe(2);
    expect(body.quality_metrics.addressed_count).toBe(1);
    expect(body.quality_metrics.dismissed_count).toBe(0);
    expect(body.quality_metrics.total_credit_micros).toBe(600_000);
    expect(body.quality_metrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-a"]);
    expect(body.quality_metrics.top_categories.map((row) => row.category)).toEqual(["logic", "style"]);
  });
});

describe("insights summary quality_metrics wire hygiene", () => {
  test("tenant isolation: another workspace's findings, rounds, usage, and credits never appear", async () => {
    const { db } = fixture();
    const mineRes = await get(db, "ws-alpha/api/insights/summary", "dana");
    expect(mineRes.status).toBe(200);
    const mineWire = await mineRes.text();
    expect(mineWire).not.toContain("foreign-only");
    expect(mineWire).not.toContain("src/foreign.ts");
    expect(mineWire).not.toContain("bot-x");
    const mine = JSON.parse(mineWire) as SummaryBody;
    expect(mine.quality_metrics.total_findings).toBe(3);
    expect(mine.quality_metrics.verified_fix_count).toBe(1);
    expect(mine.quality_metrics.total_credit_micros).toBe(1_000_000);
    expect(mine.quality_metrics.by_bot.map((row) => row.bot_id)).toEqual(["bot-a", "bot-b"]);

    const theirsRes = await get(db, "ws-beta/api/insights/summary", "olga");
    expect(theirsRes.status).toBe(200);
    const theirsWire = await theirsRes.text();
    expect(theirsWire).not.toContain("bot-a");
    expect(theirsWire).not.toContain("bot-b");
    expect(theirsWire).not.toContain("src/a.ts");
    const theirs = JSON.parse(theirsWire) as SummaryBody;
    expect(theirs.quality_metrics).toEqual({
      total_findings: 1,
      addressed_count: 1,
      dismissed_count: 0,
      open_count: 0,
      addressed_rate: 1,
      dismissal_rate: 0,
      first_pass_rate: null,
      first_pass_reviews: 0,
      first_pass_passed: 0,
      median_fix_cycle_ms: null,
      by_merge_class: {
        "must-fix": { total: 1, addressed: 1, dismissed: 0, open: 0 },
        "should-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        "may-fix": { total: 0, addressed: 0, dismissed: 0, open: 0 },
        nit: { total: 0, addressed: 0, dismissed: 0, open: 0 },
      },
      verified_fix_count: 1,
      non_fix_dismissal_count: 0,
      unverifiable_count: 0,
      unverifiable_by_reason: {},
      top_categories: [{ category: "foreign-only", count: 1 }],
      hotspot_files: [{ repo: "Acme/Widgets", file_path: "src/foreign.ts", total: 1, addressed: 1, open: 0, must_fix: 1 }],
      total_credit_micros: 900_000,
      cost_per_addressed_finding_micros: 900_000,
      by_bot: [
        {
          bot_id: "bot-x",
          bot_name: "bot-x",
          bot_workspace_name: "ws-beta",
          bot_scope: "owned",
          reviews: 1,
          addressed_findings: 1,
          total_credit_micros: 900_000,
          cost_per_addressed_finding_micros: 900_000,
        },
      ],
      feedback_summary: {
        total_feedback: 0,
        helpful_count: 0,
        false_positive_count: 0,
        intentional_count: 0,
        noisy_style_count: 0,
        precision_rate: null,
        top_false_positive_categories: [],
      },
    });
  });

  test("serialized responses contain zero internal RP field names", async () => {
    const { db } = fixture();
    const paths = [
      "ws-alpha/api/insights/summary",
      "ws-alpha/api/insights/summary?repo=acme/portal",
      "ws-alpha/api/targets/t-widgets/insights/summary?include=repos",
      "ws-empty/api/insights/summary",
    ];
    for (const path of paths) {
      const res = await get(db, path, path.startsWith("ws-empty") ? "erin" : "dana");
      expect(res.status, path).toBe(200);
      const wire = await res.text();
      const parsed = JSON.parse(wire) as unknown;
      const offending = collectKeys(parsed).filter((key) => {
        const lower = key.toLowerCase();
        return lower === "rp" || lower.includes("_rp") || lower.includes("rp_");
      });
      expect(offending, path).toEqual([]);
      expect(/"rp"\s*:/i.test(wire), path).toBe(false);
    }
  });
});
