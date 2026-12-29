import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { createInsightsStore } from "../../src/dashboard/insights-store";
import { readReviewUsage, reviewUsageMonth } from "../../src/dashboard/review-usage-store";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createTargetsStore } from "../../src/dashboard/targets-store";
import { createUser } from "../../src/dashboard/users";
import type { D1BatchResult, D1StatementLike } from "../../src/store/types";
import type { Env } from "../../src/worker/env";
import { reviewedAt } from "../helpers/insights-dates";
import { testAppPem } from "../helpers/rsa-key";
import { createMigratedTestD1, seedBot, seedTarget, withSessionSpy, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "perf", "wave", "budgets", "32-bytes!"].join("-");
const ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
const OWNER = "dana";
const MEMBER = "erin";
const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
});

type RoundtripEvent = {
  kind: "batch" | "standalone";
  sqls: string[];
};

function observeD1(db: TestD1): { observed: TestD1; events: RoundtripEvent[] } {
  const events: RoundtripEvent[] = [];
  const preparedSql = new WeakMap<object, string>();
  const innerOf = new WeakMap<object, D1StatementLike>();

  const wrapStatement = (inner: D1StatementLike, sql: string): D1StatementLike => {
    const wrapped: D1StatementLike = {
      bind(...values: unknown[]) {
        return wrapStatement(inner.bind(...values), sql);
      },
      async first<T = Record<string, unknown>>() {
        events.push({ kind: "standalone", sqls: [sql] });
        return inner.first<T>();
      },
      async all<T = Record<string, unknown>>() {
        events.push({ kind: "standalone", sqls: [sql] });
        return inner.all<T>();
      },
      async run<T = Record<string, unknown>>() {
        events.push({ kind: "standalone", sqls: [sql] });
        return inner.run<T>();
      },
    };
    preparedSql.set(wrapped, sql);
    innerOf.set(wrapped, inner);
    return wrapped;
  };

  const observed: TestD1 = {
    raw: db.raw,
    boundValueCounts: db.boundValueCounts,
    prepare(query: string) {
      return wrapStatement(db.prepare(query), query);
    },
    async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
      events.push({
        kind: "batch",
        sqls: statements.map((stmt) => preparedSql.get(stmt) ?? "<unknown>"),
      });
      return db.batch(statements.map((stmt) => innerOf.get(stmt) ?? stmt));
    },
  };
  return { observed, events };
}

function envFor(db: TestD1, mode: "saas" | "self-hosted" = "saas"): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: mode,
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: ENCRYPTION_KEY,
    DB: db,
  } as unknown as Env;
}

async function authedGet(path: string, login = OWNER): Promise<Request> {
  const session = await createSessionValue(login, null, SESSION_SECRET);
  return new Request(`https://worker.local${path}`, {
    headers: {
      Cookie: `${SESSION_COOKIE}=${session}`,
      Accept: "application/json",
    },
  });
}

async function seedWorkspaceWorld() {
  const db = createMigratedTestD1();
  const dana = await createUser(db, { login: OWNER, role: "member" });
  const erin = await createUser(db, { login: MEMBER, role: "member" });
  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)")
    .run("ws-acme", "acme", "Acme", "2026-10-01T00:00:00.000Z");
  db.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
    .run("ws-acme", dana.id, "2026-10-01T00:00:00.000Z");
  db.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)")
    .run("ws-acme", erin.id, "2026-10-01T00:00:00.000Z");

  db.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)")
    .run("ws-other", "other", "Other", "2026-10-01T00:00:00.000Z");

  const box = createSecretbox(ENCRYPTION_KEY);
  const store = createReviewBotsStore(db);
  const appId = "app-acme-1";
  const pem = await testAppPem();
  await store.createApp({
    id: appId,
    githubAppId: 9101,
    githubSlug: "acme-reviewer",
    name: "Acme Reviewer",
    privateKeyEnc: await box.encryptSecret(pem, `github_apps.private_key_enc:${appId}`),
    webhookSecretEnc: await box.encryptSecret("sec-1", `github_apps.webhook_secret_enc:${appId}`),
    createdBy: OWNER,
    workspaceId: "ws-acme",
    maxApps: null,
  });
  await store.createApp({
    id: "app-other-1",
    githubAppId: 9202,
    githubSlug: "other-reviewer",
    name: "Other Reviewer",
    privateKeyEnc: await box.encryptSecret(pem, "github_apps.private_key_enc:app-other-1"),
    webhookSecretEnc: await box.encryptSecret("sec-2", "github_apps.webhook_secret_enc:app-other-1"),
    createdBy: "bob",
    workspaceId: "ws-other",
    maxApps: null,
  });

  const targetId = seedTarget(db, appId, {
    id: "target-acme-1",
    workspaceId: "ws-acme",
    repoId: 1001,
    repoOwner: "acme",
    repoName: "api",
  });
  return { db, appId, targetId };
}

describe("Task 4 D1 wave and statement budgets", () => {
  test("appListResponse fits in <=3 route waves, emits no cross-tenant SELECT g.*, and deduplicates quota profile reads", async () => {
    const { db } = await seedWorkspaceWorld();
    const { observed, events } = observeD1(db);

    const res = await worker.fetch(await authedGet("/dashboard/acme/api/apps"), envFor(observed));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      apps: Array<{ github_app_id: number }>;
      rp_per_credit?: number;
    };
    expect(body.apps.map((a) => a.github_app_id)).toEqual([9101]);
    expect(body.rp_per_credit).toBeGreaterThan(0);

    // Middleware takes 1 batch event; route handler takes <= 3 roundtrips.
    const routeEvents = events.slice(1);
    expect(routeEvents.length).toBeLessThanOrEqual(3);

    const allSqls = routeEvents.flatMap((e) => e.sqls);
    // The Apps list must be TENANT-FIRST: the visible set starts from this
    // workspace's own mapping/installation rows, and `github_apps` is only a
    // join target. The guard reads the statement's SHAPE, so it cannot pass by
    // returning no rows or by renaming a table alias.
    const appsListSqls = allSqls.filter((sql) => /AS installed/i.test(sql));
    expect(appsListSqls).toHaveLength(1);
    expect(appsListSqls[0]).toMatch(/\bFROM\s+app_workspaces\b/i);
    expect(appsListSqls[0]).toMatch(/\bJOIN\s+github_apps\b/i);
    expect(appsListSqls[0]).not.toMatch(/\bFROM\s+github_apps\b/i);
    // Any statement that still ROOTS on the App table must carry its own
    // predicate (a scope, or a workspace EXISTS) — never a bare scan.
    for (const sql of allSqls.filter((query) => /\bFROM\s+github_apps\b/i.test(query))) {
      const predicate = sql.slice(sql.search(/\bFROM\s+github_apps\b/i));
      expect(predicate).toMatch(/\bWHERE\b/i);
      expect(predicate).toMatch(/\b(workspace_id|app_id|scope)\b/i);
    }

    // Must not execute duplicate quota_profiles lookups in the same request.
    const quotaProfileLookups = allSqls.filter((sql) => /FROM\s+quota_profiles/i.test(sql));
    expect(quotaProfileLookups.length).toBeLessThanOrEqual(1);
  });

  test("the Apps list answers newest-first (created_at DESC, id)", async () => {
    const { db, appId } = await seedWorkspaceWorld();
    const box = createSecretbox(ENCRYPTION_KEY);
    const pem = await testAppPem();
    await createReviewBotsStore(db).createApp({
      id: "app-acme-newer",
      githubAppId: 9102,
      githubSlug: "acme-newer",
      name: "Acme Newer",
      privateKeyEnc: await box.encryptSecret(pem, "github_apps.private_key_enc:app-acme-newer"),
      webhookSecretEnc: await box.encryptSecret("newer-secret", "github_apps.webhook_secret_enc:app-acme-newer"),
      createdBy: OWNER,
      workspaceId: "ws-acme",
      maxApps: null,
    });
    // Deterministic stamps: the answer orders by them, not by insert timing.
    const stamp = db.raw.prepare("UPDATE github_apps SET created_at = ? WHERE id = ?");
    stamp.run("2026-10-01T00:00:00.000Z", appId);
    stamp.run("2026-10-02T00:00:00.000Z", "app-acme-newer");

    const res = await worker.fetch(await authedGet("/dashboard/acme/api/apps"), envFor(db));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { apps: Array<{ github_app_id: number }> };
    expect(body.apps.map((app) => app.github_app_id)).toEqual([9102, 9101]);
  });

  test("appDetailSettingsRoute fits in <=2 route waves for both manager and member without leaking D4 fields", async () => {
    const { db } = await seedWorkspaceWorld();
    for (const login of [OWNER, MEMBER]) {
      const { observed, events } = observeD1(db);
      const res = await worker.fetch(await authedGet("/dashboard/acme/api/apps/9101", login), envFor(observed));
      expect(res.status).toBe(200);
      const payload = (await res.json()) as Record<string, unknown>;
      if (login === MEMBER) {
        expect(payload.can_manage).toBe(false);
        expect("delivery_summary" in payload).toBe(false);
        expect("pending_installations" in payload).toBe(false);
        expect("installation" in payload).toBe(false);
        expect("claim_setup_url" in payload).toBe(false);
      } else {
        expect(payload.can_manage).toBe(true);
        expect("delivery_summary" in payload).toBe(true);
      }
      const routeEvents = events.slice(1);
      expect(routeEvents.length).toBeLessThanOrEqual(2);
    }
  });

  test("appSettingsRoute and appBotRoute fit in <=2 route waves", async () => {
    const { db, appId } = await seedWorkspaceWorld();
    {
      const { observed, events } = observeD1(db);
      const res = await worker.fetch(
        await authedGet(`/dashboard/acme/api/review-bots/${appId}/settings`),
        envFor(observed),
      );
      expect(res.status).toBe(200);
      expect(events.slice(1).length).toBeLessThanOrEqual(2);
    }
    {
      const { observed, events } = observeD1(db);
      const res = await worker.fetch(
        await authedGet(`/dashboard/acme/api/review-bots/${appId}/bot`),
        envFor(observed),
      );
      expect(res.status).toBe(200);
      const routeEvents = events.slice(1);
      expect(routeEvents.length).toBeLessThanOrEqual(2);
      const quotaReads = routeEvents.flatMap((e) => e.sqls).filter((sql) => /FROM\s+quota_profiles/i.test(sql));
      expect(quotaReads.length).toBeLessThanOrEqual(1);
    }
  });

  test("memberListRoute, targetSettingsReadRoute, and workspaceDefaultsReadRoute each fit in 1 route wave", async () => {
    const { db, targetId } = await seedWorkspaceWorld();
    for (const path of [
      "/dashboard/acme/api/members",
      `/dashboard/acme/api/targets/${targetId}`,
      "/dashboard/acme/api/targets/all",
    ]) {
      const { observed, events } = observeD1(db);
      const res = await worker.fetch(await authedGet(path), envFor(observed));
      expect(res.status).toBe(200);
      expect(events.slice(1)).toHaveLength(1);
    }
  });

  test("listLiveWithApp uses aggregated LEFT JOIN instead of correlated review scalar subqueries and preserves order/counts", async () => {
    const { db, appId, targetId } = await seedWorkspaceWorld();
    const t2 = seedTarget(db, appId, {
      id: "target-acme-2",
      workspaceId: "ws-acme",
      repoId: 1002,
      repoOwner: "acme",
      repoName: "web",
    });
    const t3 = seedTarget(db, appId, {
      id: "target-acme-3",
      workspaceId: "ws-acme",
      repoId: 1003,
      repoOwner: "acme",
      repoName: "docs",
    });
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, target_id)
         VALUES (?, 1, 'acme', 'api', 1, 'sha1', ?, 'ship it', 'ok', ?)`,
      )
      .run("rev-1", reviewedAt(2), targetId);
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, target_id)
         VALUES (?, 1, 'acme', 'api', 2, 'sha2', ?, 'comment', 'ok', ?)`,
      )
      .run("rev-2", reviewedAt(20), targetId);
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, target_id)
         VALUES (?, 1, 'acme', 'web', 1, 'sha3', ?, 'ship it', 'ok', ?)`,
      )
      .run("rev-3", reviewedAt(15), t2);

    const { observed, events } = observeD1(db);
    const rows = await createTargetsStore(observed).listLiveWithApp("ws-acme");
    expect(events).toHaveLength(1);
    const sql = events[0]!.sqls[0]!;
    expect(sql).toMatch(/LEFT\s+JOIN\s*\(/i);
    expect(sql).not.toMatch(/\(\s*SELECT\s+MAX\(/i);

    expect(rows.map((r) => ({ id: r.id, total: r.reviews_total, d7: r.reviews_7d }))).toEqual([
      { id: targetId, total: 2, d7: 1 },
      { id: t2, total: 1, d7: 0 },
      { id: t3, total: 0, d7: 0 },
    ]);
  });

  test("createInsightsStore runs 1 db.batch() of <=11 statements and matches reference 7-query SQL output across day/week windows", async () => {
    const db = createMigratedTestD1();
    seedBot(db, "bot-ins", 9301);
    const targetA = seedTarget(db, "bot-ins", {
      id: "t-ins-a",
      workspaceId: "default",
      repoId: 2001,
      repoOwner: "acme",
      repoName: "alpha",
    });
    const targetB = seedTarget(db, "bot-ins", {
      id: "t-ins-b",
      workspaceId: "default",
      repoId: 2002,
      repoOwner: "acme",
      repoName: "beta",
    });

    const insertRev = (
      id: string,
      targetId: string,
      repo: string,
      pr: number,
      daysAgo: number,
      verdict: string,
      findings: Array<{ id: string; severity: string }>,
    ) => {
      db.raw
        .prepare(
          `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, envelope, target_id)
           VALUES (?, 1, 'acme', ?, ?, 'sha', ?, ?, 's', '{}', ?)`,
        )
        .run(id, repo, pr, reviewedAt(daysAgo), verdict, targetId);
      for (const f of findings) {
        db.raw
          .prepare("INSERT INTO findings (id, review_id, severity, category, title, body) VALUES (?, ?, ?, 'logic', 't', 'b')")
          .run(f.id, id, f.severity);
      }
    };

    insertRev("r1", targetA, "alpha", 1, 1, "ship it", [
      { id: "f1", severity: "must-fix" },
      { id: "f2", severity: "nit" },
    ]);
    // Zero-finding review must count as 1 in reviewsTotal, weeklyTrend, and dailyTrend
    insertRev("r2", targetA, "alpha", 2, 1, "ship it", []);
    insertRev("r3", targetB, "beta", 1, 12, "needs fixes", [{ id: "f3", severity: "should-fix" }]);
    insertRev("r4", targetB, "beta", 2, 45, "comment", [{ id: "f4", severity: "must-fix" }]);

    for (const opts of [
      { kind: "workspace" as const, workspaceId: "default", windowDays: 30, includeRepos: true },
      { kind: "workspace" as const, workspaceId: "default", windowDays: 30, includeRepos: false },
      { kind: "workspace" as const, workspaceId: "default", windowDays: 90, includeRepos: true },
      { kind: "target" as const, targetId: targetA, workspaceId: "default", windowDays: 7, includeRepos: false },
    ]) {
      const { observed, events } = observeD1(db);
      const actual = await createInsightsStore(observed, opts);
      expect(events).toHaveLength(1);
      expect(events[0]!.kind).toBe("batch");
      // feedback_summary adds one finding_feedback aggregate statement (11 with repos, 10 without).
      expect(events[0]!.sqls.length).toBeLessThanOrEqual(opts.includeRepos ? 11 : 10);

      // Independent reference SQL comparison on db.raw
      const scopeWhere =
        opts.kind === "workspace"
          ? "r.target_id IN (SELECT id FROM review_targets WHERE workspace_id = ? AND deleted_at IS NULL)"
          : "r.target_id = ? AND EXISTS (SELECT 1 FROM review_targets t WHERE t.id = r.target_id AND t.workspace_id = ? AND t.deleted_at IS NULL)";
      const binds =
        opts.kind === "workspace"
          ? [opts.workspaceId, opts.windowDays]
          : [opts.targetId, opts.workspaceId, opts.windowDays];
      const whereSql = `${scopeWhere} AND r.reviewed_at >= datetime('now', '-' || ? || ' days') AND r.envelope IS NOT NULL`;

      const refTotal = (
        db.raw.query(`SELECT COUNT(*) AS total FROM reviews r WHERE ${whereSql}`).get(...binds) as { total: number }
      ).total;
      const refSeverities = db.raw
        .query(
          `SELECT f.severity AS severity, COUNT(*) AS count
             FROM findings f JOIN reviews r ON r.id = f.review_id
            WHERE ${whereSql}
            GROUP BY f.severity
            ORDER BY count DESC, f.severity ASC`,
        )
        .all(...binds);
      const refWeekly = db.raw
        .query(
          `SELECT date(r.reviewed_at, '-' || ((strftime('%w', r.reviewed_at)+6)%7) || ' days') AS week_start,
                  COUNT(DISTINCT r.id) AS reviews,
                  COUNT(f.id) AS findings
             FROM reviews r LEFT JOIN findings f ON f.review_id = r.id
            WHERE ${whereSql}
            GROUP BY week_start
            ORDER BY week_start ASC`,
        )
        .all(...binds);

      expect(actual.reviewsTotal).toBe(refTotal);
      expect(actual.findingsBySeverity).toEqual(refSeverities as typeof actual.findingsBySeverity);
      expect(actual.weeklyTrend).toEqual(refWeekly as typeof actual.weeklyTrend);
      expect(actual.calibration.reviews_total).toBe(actual.reviewsTotal);
      expect(actual.calibration.avg_confidence_pct).toBeNull();
      expect(actual.calibration.avg_score_pct).toBeNull();
      if (opts.windowDays > 30) {
        expect(actual.dailyTrend).toEqual([]);
        expect(events[0]!.sqls.some((s) => /AS day_start/i.test(s))).toBe(false);
      }
    }
  });

  test("readReviewUsage avoids (? IS NULL OR w.id = ?) on single-workspace reads and uses PRIMARY KEY", async () => {
    const { db } = await seedWorkspaceWorld();
    const { observed, events } = observeD1(db);
    const window = reviewUsageMonth(new Date("2026-10-15T00:00:00.000Z"));
    const rows = await readReviewUsage(observed, window, "ws-acme");
    expect(rows.map((r) => r.workspaceId)).toEqual(["ws-acme"]);
    expect(events).toHaveLength(1);
    const sql = events[0]!.sqls[0]!;
    expect(sql).not.toMatch(/IS\s+NULL\s+OR\s+w\.id/i);
    const plan = (
      db.raw
        .query(`EXPLAIN QUERY PLAN ${sql}`)
        .all(window.start, window.end, "ws-acme") as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(plan).not.toMatch(/\bSCAN w\b/);
    expect(plan).toMatch(/SEARCH w USING (?:INDEX|PRIMARY KEY)/i);
  });

  test("listPullRequests, countPullRequestRecords, and pullRequestDetailRoute meet statement & wave budgets", async () => {
    const { db, appId, targetId } = await seedWorkspaceWorld();
    const store = createReviewBotsStore(db);
    await store.upsertPullRequest({
      appId,
      targetId,
      owner: "acme",
      repo: "api",
      prNumber: 42,
      title: "Fast path",
      state: "open",
      headSha: "abc123",
    });
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, target_id)
         VALUES ('rev-pr-42', 1, 'acme', 'api', 42, 'abc123', datetime('now'), 'ship it', 'ok', ?)`,
      )
      .run(targetId);

    {
      const { observed, events } = observeD1(db);
      const list = await createReviewBotsStore(observed).listPullRequests({
        kind: "workspace",
        workspaceId: "ws-acme",
      });
      expect(list.rows).toHaveLength(1);
      expect(list.rows[0]!.author_login).toBeNull();
      expect(list.rows[0]!.latest_review?.verdict).toBe("ship it");
      expect(list.rows[0]!.latest_review?.score).toBeNull();
      expect(list.rows[0]!.latest_review?.confidence_pct).toBeNull();
      const batchEvent = events.find((e) => e.kind === "batch");
      expect(batchEvent).toBeDefined();
      expect(batchEvent!.sqls.length).toBeLessThanOrEqual(2);
    }

    {
      const { observed, events } = observeD1(db);
      const counts = await createReviewBotsStore(observed).countPullRequestRecords(
        { kind: "workspace", workspaceId: "ws-acme" },
        "acme",
        "api",
        42,
      );
      expect(counts).toEqual({ findings: 0, reviews: 1, failures: 0, must_fix: 0 });
      expect(events).toHaveLength(1);
      expect(events[0]!.kind).toBe("batch");
      expect(events[0]!.sqls.length).toBeLessThanOrEqual(3);
    }

    {
      const { observed, events } = observeD1(db);
      const res = await worker.fetch(
        await authedGet("/dashboard/acme/api/pull-requests/acme/api/42"),
        envFor(observed),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        pull_request: { author_login: string | null; check_min_score: number | null };
        latest_review: { round: number | null; caps: string | null; score_version: string | null };
      };
      expect(body.pull_request.author_login).toBeNull();
      expect(body.pull_request.check_min_score).toBe(80);
      expect(body.latest_review.round).toBeNull();
      expect(body.latest_review.caps).toBeNull();
      expect(body.latest_review.score_version).toBeNull();
      const routeEvents = events.slice(1);
      // 1 wave for head+counts batch (+ liveReviewLocks in parallel)
      expect(routeEvents.filter((e) => e.kind === "batch")).toHaveLength(1);
      expect(routeEvents.length).toBeLessThanOrEqual(2);
    }

    // Zero scores and beta.3 caps must survive through the same budget.
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, envelope, target_id)
         VALUES ('rev-pr-43', 1, 'acme', 'api', 42, 'abc124', datetime('now'), 'ship it', 'ok', ?, ?)`,
      )
      .run(
        JSON.stringify({
          tally: {
            scorePct: 0,
            confidence: { pct: 0, tier: "low" },
            calibration_status: "beta",
            caps: ["partial-seat-coverage"],
            score_version: "scoring-v2.0-beta.3",
          },
        }),
        targetId,
      );
    {
      const { observed, events } = observeD1(db);
      const res = await worker.fetch(
        await authedGet("/dashboard/acme/api/pull-requests/acme/api/42"),
        envFor(observed),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        latest_review: {
          score: number | null;
          confidence_pct: number | null;
          confidence_tier: string | null;
          round: number | null;
          caps: string | null;
          score_version: string | null;
        };
      };
      expect(body.latest_review.score).toBe(0);
      expect(body.latest_review.confidence_pct).toBe(0);
      expect(body.latest_review.confidence_tier).toBe("low");
      expect(body.latest_review.round).toBeNull();
      expect(body.latest_review.caps).toBe('["partial-seat-coverage"]');
      expect(body.latest_review.score_version).toBe("scoring-v2.0-beta.3");
      const routeEvents = events.slice(1);
      expect(routeEvents.filter((e) => e.kind === "batch")).toHaveLength(1);
      expect(routeEvents.length).toBeLessThanOrEqual(2);
    }
  });

  test("walkInstallationRepositories runs bounded concurrency, skips getInstallationBinding, caches 30s, and honors ?refresh=1", async () => {
    const { db, appId } = await seedWorkspaceWorld();
    const store = createReviewBotsStore(db);
    const installationIds = [101, 102, 103, 104, 105, 106];
    for (const id of installationIds) {
      await store.upsertInstallation({
        appId,
        installationId: id,
        accountLogin: `org-${id}`,
        authoritative: true,
      });
    }

    let activeFetches = 0;
    let maxConcurrent = 0;
    let totalGitHubListingCalls = 0;

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
      if (mint) {
        return new Response(JSON.stringify({ token: `tok-${mint[1]}` }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("https://api.github.com/installation/repositories?")) {
        totalGitHubListingCalls += 1;
        activeFetches += 1;
        maxConcurrent = Math.max(maxConcurrent, activeFetches);
        await new Promise((r) => setTimeout(r, 15));
        activeFetches -= 1;
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const id = Number(auth.replace("Bearer tok-", ""));
        return new Response(
          JSON.stringify({
            total_count: 1,
            repositories: [{ id: 5000 + id, name: `repo-${id}`, owner: { login: `org-${id}` } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const { observed, events } = observeD1(db);
    const first = await worker.fetch(
      await authedGet("/dashboard/acme/api/apps/9101/installation-repositories"),
      envFor(observed),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { repositories: Array<{ repo_id: number }> };
    expect(firstBody.repositories).toHaveLength(6);
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(6);
    expect(totalGitHubListingCalls).toBe(6);

    // Zero getInstallationBinding D1 queries during the walk
    const allSqls = events.flatMap((e) => e.sqls);
    expect(allSqls.some((sql) => /FROM\s+github_app_installations\s+i.*WHERE\s+i\.app_id\s*=\s*\?\s*AND\s+i\.installation_id\s*=\s*\?/i.test(sql))).toBe(false);

    // Second call within 30s hits cache: 0 GitHub listing calls
    const second = await worker.fetch(
      await authedGet("/dashboard/acme/api/apps/9101/installation-repositories"),
      envFor(observed),
    );
    expect(second.status).toBe(200);
    expect(totalGitHubListingCalls).toBe(6);

    // ?refresh=1 bypasses the 30s cache
    const refreshed = await worker.fetch(
      await authedGet("/dashboard/acme/api/apps/9101/installation-repositories?refresh=1"),
      envFor(observed),
    );
    expect(refreshed.status).toBe(200);
    expect(totalGitHubListingCalls).toBe(12);
  });
});

/**
 * The two GitHub answers the installation walk needs, counted so a cache hit
 * and a fresh walk are distinguishable. `hold` blocks the FIRST listing.
 */
function stubInstallationWalk(
  options: { hold?: Promise<void>; holdAfter?: () => void } = {},
): { listings: () => number } {
  let listings = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) {
      return new Response(JSON.stringify({ token: "tok-walk" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://api.github.com/installation/repositories?")) {
      listings += 1;
      if (options.hold !== undefined && listings === 1) {
        options.holdAfter?.();
        await options.hold;
      }
      return new Response(
        JSON.stringify({
          total_count: 1,
          repositories: [{ id: 5001, name: "api", owner: { login: "acme" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return { listings: () => listings };
}

async function authedPost(path: string, login = OWNER): Promise<Request> {
  const session = await createSessionValue(login, null, SESSION_SECRET);
  return new Request(`https://worker.local${path}`, {
    method: "POST",
    headers: { Cookie: `${SESSION_COOKIE}=${session}` },
  });
}

/** The operator console's App share switch, as the admin route serves it. */
async function operatorScope(
  db: TestD1,
  appId: string,
  scope: "owned" | "shared",
  confirm = false,
): Promise<Response> {
  const session = await createSessionValue(OWNER, null, SESSION_SECRET);
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin/api/bots/${appId}/scope`, {
      method: "PATCH",
      headers: { Cookie: `${SESSION_COOKIE}=${session}`, "Content-Type": "application/json" },
      body: JSON.stringify({ scope, confirm }),
    }),
    { ...envFor(db), PLATFORM_OPERATORS: OWNER } as Env,
  );
}

describe("installation repository cache ownership", () => {
  const PICKER = "/dashboard/acme/api/apps/9101/installation-repositories";

  async function warmWorld() {
    const { db, appId } = await seedWorkspaceWorld();
    // One installation nobody claimed: an OWNED App admits it, a SHARED App
    // sees only this workspace's claims, so the scope changes the answer.
    await createReviewBotsStore(db).upsertInstallation({
      appId,
      installationId: 501,
      accountLogin: "org-501",
      authoritative: true,
    });
    return { db, appId };
  }

  async function readPicker(db: TestD1, path = PICKER): Promise<{ repositories: unknown[] }> {
    const res = await worker.fetch(await authedGet(path), envFor(db));
    expect(res.status).toBe(200);
    return (await res.json()) as { repositories: unknown[] };
  }

  test("a listing cache hit still re-reads the authorization facts", async () => {
    const { db, appId } = await warmWorld();
    const github = stubInstallationWalk();
    expect((await readPicker(db)).repositories).toHaveLength(1);
    expect(github.listings()).toBe(1);

    // Only GitHub's listing is cached: another workspace's live target is a
    // workspace fact and must be read on this response, not replayed from the
    // entry.
    db.raw
      .prepare(
        `INSERT INTO review_targets
           (id, workspace_id, app_id, name, repo_id, repo_owner, repo_name,
            follow_workspace_defaults, created_by, created_at, updated_at)
         VALUES ('t-other-owned', 'ws-other', ?, 'api', 5001, 'acme', 'api', 1, 'acme',
                 '2026-10-02T00:00:00.000Z', '2026-10-02T00:00:00.000Z')`,
      )
      .run(appId);

    expect((await readPicker(db)).repositories).toEqual([]);
    expect(github.listings()).toBe(1);
  });

  test("an invalidation from a mutation session reaches the base-binding entry", async () => {
    const { db: baseDb } = await warmWorld();
    // A session-capable double: the mutation routes open `first-primary`
    // handles, and those handles must still drop the base-binding entry.
    const { db } = withSessionSpy(baseDb);
    const github = stubInstallationWalk();
    await readPicker(db);
    expect(github.listings()).toBe(1);

    for (const action of ["disable", "enable"]) {
      const res = await worker.fetch(
        await authedPost(`/dashboard/acme/apps/9101/${action}`),
        envFor(db),
      );
      expect(res.status).toBe(200);
    }

    expect((await readPicker(db)).repositories).toHaveLength(1);
    expect(github.listings()).toBe(2);
  });

  test("an older in-flight walk cannot reinsert the entry an invalidation removed", async () => {
    const { db: baseDb } = await warmWorld();
    const { db } = withSessionSpy(baseDb);
    const hold = Promise.withResolvers<void>();
    const listingReached = Promise.withResolvers<void>();
    const github = stubInstallationWalk({ hold: hold.promise, holdAfter: listingReached.resolve });

    const pending = worker.fetch(await authedGet(PICKER), envFor(db));
    await listingReached.promise;
    for (const action of ["disable", "enable"]) {
      const res = await worker.fetch(
        await authedPost(`/dashboard/acme/apps/9101/${action}`),
        envFor(db),
      );
      expect(res.status).toBe(200);
    }
    hold.resolve();
    expect((await pending).status).toBe(200);
    expect(github.listings()).toBe(1);

    // The pre-invalidation walk is not a cache entry: this read must walk.
    expect((await readPicker(db)).repositories).toHaveLength(1);
    expect(github.listings()).toBe(2);
  });

  test("an operator App scope change advances the base-binding generation, so a held walk cannot republish", async () => {
    const { db: baseDb, appId } = await warmWorld();
    baseDb.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', 'ws-acme', ?, 'fixture')`,
      )
      .run("2026-10-01T00:00:00.000Z");
    const { db } = withSessionSpy(baseDb);
    const hold = Promise.withResolvers<void>();
    const listingReached = Promise.withResolvers<void>();
    const github = stubInstallationWalk({ hold: hold.promise, holdAfter: listingReached.resolve });

    // The held walk is the App's `owned`-scope answer.
    const pending = worker.fetch(await authedGet(PICKER), envFor(db));
    await listingReached.promise;
    expect((await operatorScope(db, appId, "shared")).status).toBe(200);
    hold.resolve();
    expect((await pending).status).toBe(200);
    expect(github.listings()).toBe(1);

    // Sharing seeded the official default; release it so the switch may unshare.
    baseDb.raw.prepare("UPDATE workspaces SET default_app_id = NULL WHERE id = 'ws-acme'").run();
    expect((await operatorScope(db, appId, "owned", true)).status).toBe(200);

    // Back on the held walk's own scope: its answer must not be republished.
    expect((await readPicker(db)).repositories).toHaveLength(1);
    expect(github.listings()).toBe(2);
  });

  test("retained entries stay bounded, so the oldest pair is evicted", async () => {
    const { db } = await seedWorkspaceWorld();
    const github = stubInstallationWalk();
    const box = createSecretbox(ENCRYPTION_KEY);
    const pem = await testAppPem();
    const store = createReviewBotsStore(db);
    // One more than the retained-entry bound; each App gets one installation so
    // every warm walk is exactly one GitHub listing call.
    const appCount = 17;
    for (let index = 0; index < appCount; index += 1) {
      const id = `app-walk-${index}`;
      await store.createApp({
        id,
        githubAppId: 9700 + index,
        githubSlug: `walk-${index}`,
        name: `Walk ${index}`,
        privateKeyEnc: await box.encryptSecret(pem, `github_apps.private_key_enc:${id}`),
        webhookSecretEnc: await box.encryptSecret(`secret-${index}`, `github_apps.webhook_secret_enc:${id}`),
        createdBy: OWNER,
        workspaceId: "ws-acme",
        maxApps: null,
      });
      await store.upsertInstallation({
        appId: id,
        installationId: 800 + index,
        accountLogin: `org-${index}`,
        authoritative: true,
      });
    }
    const pathFor = (githubAppId: number) =>
      `/dashboard/acme/api/apps/${githubAppId}/installation-repositories`;

    await readPicker(db, pathFor(9700));
    for (let index = 1; index < appCount; index += 1) await readPicker(db, pathFor(9700 + index));
    expect(github.listings()).toBe(appCount);

    await readPicker(db, pathFor(9700));
    expect(github.listings()).toBe(appCount + 1);
  });
});
