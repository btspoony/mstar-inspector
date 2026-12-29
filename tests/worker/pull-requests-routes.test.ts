import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser } from "../../src/dashboard/users";
import { parsePullRequestDetail, parseRecordPage } from "../../src/spa/pages/data";
import { syncSplitPair, createMigratedTestD1, seedTarget, type TestD1, syncReviewBotColumn } from "../store/helpers";

const SESSION_SECRET = ["test", "dashboard", "session", "secret", "32-bytes!"].join("-");
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const ACME_APP_ID = 3001;
const OTHER_APP_ID = 3002;

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

async function seedApp(
  db: TestD1,
  opts: { id: string; githubAppId: number; workspaceId: string; slug: string },
): Promise<void> {
  const now = new Date().toISOString();
  db.raw.prepare(
      `INSERT INTO github_apps
         (id, github_slug, github_app_id, name, private_key_enc, webhook_secret_enc,
          created_by, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'v1.primary.aXZpdi.cHJldGV4dA==', 'v1.primary.aXZpdi.cHJldGV4dA==',
               'octocat', 'active', ?, ?)`,
    )
    .run(opts.id, opts.slug, opts.githubAppId, opts.slug, now, now);
  // The split pair: the bot row and the default-workspace mapping the
  // same-id invariant of this release requires beside the App row.
  syncSplitPair(db);
  db.raw
    .prepare("INSERT OR REPLACE INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)")
    .run(opts.id, opts.workspaceId);
  seedTarget(db, opts.id, { id: `target-${opts.id}`, workspaceId: opts.workspaceId });
}

async function fixture(): Promise<TestD1> {
  const db = createMigratedTestD1();
  const now = new Date().toISOString();
  const workspaces: Array<[string, string]> = [
    ["ws-acme", "acme"],
    ["ws-other", "other"],
  ];
  for (const [id, slug] of workspaces) {
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
      )
      .run(id, slug, slug, now);
  }
  const octocat = await createUser(db, { login: "octocat", role: "member" });
  db.raw
    .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('ws-acme', ?, 'owner', ?)")
    .run(octocat.id, now);
  await seedApp(db, { id: "app-acme", githubAppId: ACME_APP_ID, workspaceId: "ws-acme", slug: "acme-app" });
  await seedApp(db, { id: "app-other", githubAppId: OTHER_APP_ID, workspaceId: "ws-other", slug: "other-app" });
  await createReviewBotsStore(db).upsertPullRequest({
    appId: "app-acme",
    targetId: "target-app-acme",
    owner: "acme",
    repo: "widgets",
    prNumber: 131,
    title: "Add a thing",
    state: "open",
    headSha: "sha-1",
  });
  return db;
}

async function getFace(path: string, db: TestD1, login = "octocat"): Promise<Response> {
  return worker.fetch(
    new Request(`https://worker.local${path}`, {
      headers: { Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}` },
    }),
    envFor(db),
  );
}

describe("GET /api/targets/:targetId/pull-requests", () => {
  test("a PR with null title / head_sha still appears, with empty strings", async () => {
    const db = await fixture();
    await createReviewBotsStore(db).upsertPullRequest({
      appId: "app-acme",
      targetId: "target-app-acme",
      owner: "acme",
      repo: "widgets",
      prNumber: 132,
      state: "open",
    });
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests`, db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pull_requests: Array<Record<string, unknown>> };
    const sparse = body.pull_requests.find((row) => row.number === 132);
    expect(sparse).toMatchObject({ title: "", head_sha: "" });
  });

  test("an unknown state is clamped to 'open'", async () => {
    const db = await fixture();
    db.raw
      .prepare("UPDATE pull_requests SET state = 'draft-ish' WHERE app_id = 'app-acme' AND pr_number = 131")
      .run();
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests`, db);
    const body = (await res.json()) as { pull_requests: Array<Record<string, unknown>> };
    expect(body.pull_requests[0]!.state).toBe("open");
  });

  test("lists this App's PRs with the contract row shape", async () => {
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests`, await fixture());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pull_requests: Array<Record<string, unknown>>;
      repos: string[];
    };
    expect(body.pull_requests.length).toBe(1);
    expect(body.pull_requests[0]).toMatchObject({
      number: 131,
      owner: "acme",
      repo: "widgets",
      title: "Add a thing",
      state: "open",
      head_sha: "sha-1",
      author_login: null,
      latest_review: null,
      failure_count: 0,
      reviewing: { state: "none" },
    });
    expect(body.repos).toEqual(["acme/widgets"]);
  });

  test("?repo=owner/name filters the list server-side; `repos` still lists the whole ledger", async () => {
    const db = await fixture();
    await createReviewBotsStore(db).upsertPullRequest({
      appId: "app-acme",
      targetId: "target-app-acme",
      owner: "acme",
      repo: "gadgets",
      prNumber: 7,
      state: "open",
    });
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests?repo=acme/gadgets`, db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pull_requests: Array<{ number: number }>; repos: string[] };
    expect(body.pull_requests.map((row) => row.number)).toEqual([7]);
    expect(body.repos).toEqual(["acme/gadgets", "acme/widgets"]);
  });

  test("a well-formed repository with no rows answers an empty list, not a 404", async () => {
    const db = await fixture();
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests?repo=acme/nothing`, db);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pull_requests: [], repos: ["acme/widgets"] });
  });

  for (const malformed of ["a/b/c", "a/", "/b", "a", ""]) {
    test(`a malformed repo query (${JSON.stringify(malformed)}) is a 400, never a filtered 200`, async () => {
      const db = await fixture();
      const res = await getFace(
        `/dashboard/acme/api/targets/target-app-acme/pull-requests?repo=${encodeURIComponent(malformed)}`,
        db,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid repo" });
    });
  }

  test("a target from another workspace answers the same 404 as an unknown one", async () => {
    const db = await fixture();
    const cross = await getFace(`/dashboard/acme/api/targets/target-app-other/pull-requests`, db);
    expect(cross.status).toBe(404);
    expect(await cross.json()).toEqual({ error: "unknown target" });
  });

  test("without a session → 302 to login", async () => {
    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/acme/api/targets/target-app-acme/pull-requests`),
      envFor(await fixture()),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/login");
  });
});

const detailPath = `/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/widgets/131`;
const sectionPath = (section: "findings" | "reviews" | "failures") => `${detailPath}/${section}`;

function seedInstallation(db: TestD1): void {
  db.raw
    .prepare(
      "INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at) VALUES ('i1', 'app-acme', 77, 'acme', datetime('now'))",
    )
    .run();
}

function seedReviews(db: TestD1, count: number): void {
  for (let index = 0; index < count; index += 1) {
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, reviewed_at, app_id, bot_id, target_id)
         VALUES (?, 77, 'acme', 'widgets', 131, ?, 'comment', ?, 'app-acme','app-acme', 'target-app-acme')`,
      )
      .run(`r-${index}`, `sha-${index}`, `2026-01-${String(index + 1).padStart(2, "0")} 00:00:00`);
  syncReviewBotColumn(db);
  }
}

function seedFailure(db: TestD1, id = "fx-1"): void {
  db.raw
    .prepare(
      `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, target_id)
       VALUES (?, 77, 'acme', 'widgets', 131, 'sha-1', 'sandbox', 'timeout', 'target-app-acme')`,
    )
    .run(id);
}

function seedFindings(
  db: TestD1,
  entries: Array<{
    id: string;
    findingId: string;
    mergeClass: string;
    filePath: string | null;
    lineStart: number | null;
    fix?: unknown;
    fixedJson?: string;
    firstSeenRound?: number;
    lastSeenRound?: number;
    state?: "open" | "addressed" | "dismissed";
    lastAssessmentJson?: string | null;
  }>,
): void {
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
       VALUES ('p1', 'app-acme', 77, 'acme', 'widgets', 131, 'sha-1', 'review', 'applied', '{}', 1, 1)`,
    )
    .run();
  for (const entry of entries) {
    db.raw
      .prepare(
        `INSERT INTO review_findings
           (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
            first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
            first_seen_round, last_seen_round, state, last_assessment_json, created_ms, updated_ms, target_id)
         VALUES (?, 'app-acme', 77, 'acme', 'widgets', 131, ?, ?, 'p1', 'p1', 'sha-1', 'sha-1', ?, ?, ?, ?, 1, 1, 'target-app-acme')`,
      )
      .run(
        entry.id,
        entry.findingId,
        entry.fixedJson ??
          JSON.stringify({
            title: `Finding ${entry.findingId}`,
            body: "",
            filePath: entry.filePath,
            lineStart: entry.lineStart,
            lineEnd: entry.lineStart,
            mergeClass: entry.mergeClass,
            category: null,
            fingerprintHint: null,
            ...(entry.fix === undefined ? {} : { fix: entry.fix }),
          }),
        entry.firstSeenRound ?? 1,
        entry.lastSeenRound ?? entry.firstSeenRound ?? 1,
        entry.state ?? "open",
        entry.lastAssessmentJson ?? null,
      );
  }
}

describe("GET /api/targets/:targetId/pull-requests/:owner/:repo/:number", () => {
  test("a review with NULL provider / model round-trips as empty strings", async () => {
    const db = await fixture();
    seedInstallation(db);
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, summary_md, model, provider, app_id, bot_id, target_id)
         VALUES ('r-null', 77, 'acme', 'widgets', 131, 'sha-1', 'comment', NULL, NULL, NULL, 'app-acme','app-acme', 'target-app-acme')`,
      )
      .run();
  syncReviewBotColumn(db);

    const head = (await (await getFace(detailPath, db)).json()) as { counts: { reviews: number } };
    expect(head.counts.reviews).toBe(1);

    const res = await getFace(sectionPath("reviews"), db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(body.total).toBe(1);
    expect(body.items[0]).toMatchObject({ verdict: "comment", model: "", provider: "" });
  });

  test("a review row carries its round, its per-class tally and its run time; the retired numeric total is not on the wire", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedReviews(db, 2);
    db.raw.prepare("UPDATE reviews SET duration_ms = 42000 WHERE id = 'r-1'").run();
    db.raw
      .prepare("INSERT INTO findings (id, review_id, severity, title) VALUES ('f-1', 'r-1', 'must-fix', 'a')")
      .run();

    const res = await getFace(sectionPath("reviews"), db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(body.total).toBe(2);
    expect(body.items.map((item) => [item.round, item.duration_ms])).toEqual([
      [2, 42_000],
      [1, null],
    ]);
    expect(Object.keys(body.items[0]!).sort()).toEqual([
      "calibration_status",
      "caps",
      "confidence_pct",
      "confidence_tier",
      "dimensions",
      "duration_ms",
      "head_sha",
      "model",
      "provider",
      "reviewed_at",
      "round",
      "score",
      "score_version",
      "severity_counts",
      "verdict",
    ]);
    expect(JSON.parse(String(body.items[0]!.severity_counts))).toEqual({ "must-fix": 1 });
  });

  test("each reviews page row carries its per-severity finding counts", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedReviews(db, 2);
    for (const [id, severity] of [
      ["f-1", "must-fix"],
      ["f-2", "must-fix"],
      ["f-3", "should-fix"],
    ] as const) {
      db.raw
        .prepare("INSERT INTO findings (id, review_id, severity, title) VALUES (?, 'r-1', ?, 'a')")
        .run(id, severity);
    }

    const res = await getFace(sectionPath("reviews"), db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ round: number; severity_counts: string }> };
    expect(body.items.map((item) => item.round)).toEqual([2, 1]);
    expect(JSON.parse(body.items[0]!.severity_counts)).toEqual({ "must-fix": 2, "should-fix": 1 });
    expect(body.items[1]!.severity_counts).toBe("{}");
  });

  test("detail carries author_login, effective check_min_score and latest_review round/caps/score_version", async () => {
    const db = await fixture();
    seedInstallation(db);
    db.raw
      .prepare("UPDATE pull_requests SET author_login = 'octocat' WHERE app_id = 'app-acme' AND pr_number = 131")
      .run();
    db.raw
      .prepare("UPDATE workspaces SET check_min_score = 88 WHERE id = 'ws-acme'")
      .run();
    db.raw
      .prepare("UPDATE review_targets SET follow_workspace_defaults = 1, review_config_override_mask = 0 WHERE id = 'target-app-acme'")
      .run();
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, reviewed_at, app_id, bot_id, target_id, envelope)
         VALUES ('r-env', 77, 'acme', 'widgets', 131, 'sha-1', 'ship it', '2026-01-02 00:00:00', 'app-acme', 'app-acme', 'target-app-acme', ?)`,
      )
      .run(
        JSON.stringify({
          tally: {
            caps: ["partial-seat-coverage"],
            score_version: "scoring-v2.0-beta.3",
          },
        }),
      );
    syncReviewBotColumn(db);

    const res = await getFace(detailPath, db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pull_request: Record<string, unknown>;
      latest_review: Record<string, unknown>;
    };
    expect(body.pull_request).toMatchObject({
      author_login: "octocat",
      check_min_score: 88,
    });
    expect(body.latest_review).toMatchObject({
      round: null,
      caps: '["partial-seat-coverage"]',
      score_version: "scoring-v2.0-beta.3",
    });

    const reviews = (await (await getFace(sectionPath("reviews"), db)).json()) as {
      items: Array<Record<string, unknown>>;
    };
    expect(reviews.items[0]).toMatchObject({
      caps: '["partial-seat-coverage"]',
      score_version: "scoring-v2.0-beta.3",
    });

    const list = (await (await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests`, db)).json()) as {
      pull_requests: Array<Record<string, unknown>>;
    };
    expect(list.pull_requests[0]!.author_login).toBe("octocat");
  });

  test("findings default open-only; ?include_resolved=1 adds addressed/dismissed with state and summary", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFindings(db, [
      { id: "row-open", findingId: "F-open", mergeClass: "must-fix", filePath: "src/a.ts", lineStart: 1 },
      {
        id: "row-addressed",
        findingId: "F-addressed",
        mergeClass: "nit",
        filePath: "src/a.ts",
        lineStart: 2,
        state: "addressed",
        lastSeenRound: 3,
        lastAssessmentJson: JSON.stringify({ disposition: "addressed", reason: "verified-fix" }),
      },
      {
        id: "row-dismissed",
        findingId: "F-dismissed",
        mergeClass: "nit",
        filePath: "src/a.ts",
        lineStart: 3,
        state: "dismissed",
        lastSeenRound: 2,
        lastAssessmentJson: JSON.stringify({ disposition: "dismissed", reason: "not actionable" }),
      },
    ]);

    const open = (await (await getFace(sectionPath("findings"), db)).json()) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    expect(open.total).toBe(1);
    expect(open.items[0]).toMatchObject({
      finding_id: "F-open",
      state: "open",
      last_seen_round: 1,
      resolution_summary: null,
    });

    const all = (await (await getFace(`${sectionPath("findings")}?include_resolved=1`, db)).json()) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    expect(all.total).toBe(3);
    const byId = new Map(all.items.map((item) => [item.finding_id, item]));
    expect(byId.get("F-addressed")).toMatchObject({
      state: "addressed",
      last_seen_round: 3,
      resolution_summary: "addressed: verified-fix",
    });
    expect(byId.get("F-dismissed")).toMatchObject({
      state: "dismissed",
      last_seen_round: 2,
      resolution_summary: "dismissed: not actionable",
    });

    for (const bad of ["=0", "=true", "=yes"]) {
      const res = await getFace(`${sectionPath("findings")}?include_resolved${bad}`, db);
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid filter" });
    }
    const empty = await getFace(`${sectionPath("findings")}?include_resolved=`, db);
    expect(empty.status).toBe(200);
  });

  test("a repo-wide finding (null file_path) round-trips as ''", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFindings(db, [
      { id: "row-1", findingId: "F-1", mergeClass: "nit", filePath: null, lineStart: null, firstSeenRound: 2, lastSeenRound: 3 },
      { id: "row-2", findingId: "F-2", mergeClass: "must-fix", filePath: "src/a.ts", lineStart: 3, firstSeenRound: 3, lastSeenRound: 5 },
    ]);

    const res = await getFace(sectionPath("findings"), db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items[0]).toMatchObject({ finding_id: "F-2", review_round: 3 });
    expect(body.items[1]).toMatchObject({ finding_id: "F-1", file_path: "", line: null, review_round: 2 });
  });

  test("returns the head row and its counts only — no record arrays", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedReviews(db, 2);
    seedFailure(db);
    seedFindings(db, [
      { id: "row-1", findingId: "F-1", mergeClass: "must-fix", filePath: "src/a.ts", lineStart: 3 },
      { id: "row-2", findingId: "F-2", mergeClass: "nit", filePath: null, lineStart: null },
    ]);

    const res = await getFace(detailPath, db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pull_request: Record<string, unknown>;
      counts: Record<string, number>;
      latest_review: Record<string, unknown> | null;
    };
    expect(Object.keys(body).sort()).toEqual(["counts", "latest_review", "pull_request"]);
    expect(body.pull_request).toMatchObject({
      number: 131,
      owner: "acme",
      repo: "widgets",
      author_login: null,
      check_min_score: 80,
    });
    expect(body.pull_request).not.toHaveProperty("failure_count");
    expect(body.pull_request).not.toHaveProperty("latest_review");
    expect(body.latest_review).toEqual({
      verdict: "comment",
      model: "",
      provider: "",
      reviewed_at: "2026-01-02 00:00:00",
      head_sha: "sha-1",
      round: null,
      caps: null,
      score_version: null,
      score: null,
      confidence_pct: null,
      confidence_tier: null,
      calibration_status: null,
      dimensions: null,
    });
    expect(body.counts).toEqual({ findings: 2, reviews: 2, failures: 1, must_fix: 1 });
  });

  test("the SPA parser reads this route's own body: attribution on the head, the tally on the reviews page", async () => {
    const db = await fixture();
    seedInstallation(db);
    db.raw
      .prepare(
        `INSERT INTO reviews (id, installation_id, owner, repo, pr_number, head_sha, verdict, summary_md, model, provider, reviewed_at, app_id, bot_id, target_id)
         VALUES ('r-attributed', 77, 'acme', 'widgets', 131, 'sha-1', 'needs fixes', 'The race is reachable.', 'kimi-for-coding', 'openrouter', '2026-01-02 00:00:00', 'app-acme','app-acme', 'target-app-acme')`,
      )
      .run();
  syncReviewBotColumn(db);
    db.raw
      .prepare(
        `INSERT INTO findings (id, review_id, severity, title)
         VALUES ('f-1', 'r-attributed', 'must-fix', 'a'), ('f-2', 'r-attributed', 'nit', 'b')`,
      )
      .run();

    const res = await getFace(detailPath, db);
    expect(res.status).toBe(200);
    const parsed = parsePullRequestDetail(await res.json());
    expect(parsed).not.toBeNull();
    expect(parsed?.latest_review).toEqual({
      verdict: "needs fixes",
      model: "kimi-for-coding",
      provider: "openrouter",
      reviewed_at: "2026-01-02 00:00:00",
      head_sha: "sha-1",
    });
    expect(parsed?.latest_review).not.toHaveProperty("findings");
    const reviewsPage = parseRecordPage("reviews", await (await getFace(sectionPath("reviews"), db)).json());
    expect(reviewsPage?.items[0]).toMatchObject({ round: 1 });
    expect(reviewsPage?.items[0]?.severity_counts).toEqual({ "must-fix": 1, nit: 1 });
  });

  test("each section pages with limit and offset, and defaults to 10 rows", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedReviews(db, 12);
    const first = (await (await getFace(sectionPath("reviews"), db)).json()) as {
      items: Array<{ reviewed_at: string }>;
      total: number;
      limit: number;
    };
    expect(first.total).toBe(12);
    expect(first.items).toHaveLength(10);
    expect(first.items[0]?.reviewed_at).toBe("2026-01-12 00:00:00");
    expect(first.limit).toBe(10);

    const paged = (await (await getFace(`${sectionPath("reviews")}?limit=2&offset=2`, db)).json()) as {
      items: Array<{ reviewed_at: string }>;
      total: number;
      limit: number;
    };
    expect(paged.total).toBe(12);
    expect(paged.limit).toBe(2);
    expect(paged.items.map((item) => item.reviewed_at)).toEqual([
      "2026-01-10 00:00:00",
      "2026-01-09 00:00:00",
    ]);
  });

  test("findings severity filters exactly and returns the filtered total", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFindings(db, [
      { id: "row-1", findingId: "F-1", mergeClass: "must-fix", filePath: "src/a.ts", lineStart: 3 },
      { id: "row-2", findingId: "F-2", mergeClass: "nit", filePath: null, lineStart: null },
      { id: "row-3", findingId: "F-3", mergeClass: "should-fix", filePath: null, lineStart: null },
    ]);
    const all = (await (await getFace(sectionPath("findings"), db)).json()) as { total: number };
    expect(all.total).toBe(3);

    const ids = async (severity: string) => {
      const body = (await (await getFace(`${sectionPath("findings")}?severity=${severity}`, db)).json()) as {
        items: Array<{ finding_id: string }>;
        total: number;
      };
      return { ids: body.items.map((item) => item.finding_id), total: body.total };
    };
    expect(await ids("must-fix")).toEqual({ ids: ["F-1"], total: 1 });
    expect(await ids("should-fix")).toEqual({ ids: ["F-3"], total: 1 });
    expect(await ids("nit")).toEqual({ ids: ["F-2"], total: 1 });

    const noFilter = (await (await getFace(`${sectionPath("findings")}?severity=`, db)).json()) as {
      total: number;
    };
    expect(noFilter.total).toBe(3);

    const unknown = await getFace(`${sectionPath("findings")}?severity=blocker`, db);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "invalid severity" });

    const unknownPr = await getFace(
      `/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/widgets/999/findings?severity=blocker`,
      db,
    );
    expect(unknownPr.status).toBe(404);
    expect(await unknownPr.json()).toEqual({ error: "unknown pull request" });
  });

  test("findings items carry fix exact text or null across the negative cases", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFindings(db, [
      { id: "row-fix", findingId: "F-fix", mergeClass: "must-fix", filePath: "src/a.ts", lineStart: 3, fix: "  Swap the order  " },
      { id: "row-absent", findingId: "F-absent", mergeClass: "nit", filePath: null, lineStart: null },
      { id: "row-null", findingId: "F-null", mergeClass: "nit", filePath: null, lineStart: null, fix: null },
      { id: "row-empty", findingId: "F-empty", mergeClass: "nit", filePath: null, lineStart: null, fix: "" },
      { id: "row-blank", findingId: "F-blank", mergeClass: "nit", filePath: null, lineStart: null, fix: " \n\t " },
      { id: "row-number", findingId: "F-number", mergeClass: "nit", filePath: null, lineStart: null, fix: 42 },
      { id: "row-object", findingId: "F-object", mergeClass: "nit", filePath: null, lineStart: null, fix: { text: "no" } },
      { id: "row-invalid", findingId: "F-invalid", mergeClass: "nit", filePath: null, lineStart: null, fixedJson: "{not json" },
    ]);

    const res = await getFace(sectionPath("findings"), db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(body.total).toBe(8);
    const fixes = new Map(body.items.map((item) => [item.finding_id, item.fix]));
    expect(fixes.get("F-fix")).toBe("  Swap the order  ");
    for (const id of ["F-absent", "F-null", "F-empty", "F-blank", "F-number", "F-object", "F-invalid"]) {
      expect(fixes.get(id), id).toBeNull();
    }
  });

  test("severity and unclassified filters do not throw on invalid original_json", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFindings(db, [
      { id: "row-1", findingId: "F-1", mergeClass: "must-fix", filePath: "src/a.ts", lineStart: 3 },
      { id: "row-bad", findingId: "F-bad", mergeClass: "nit", filePath: null, lineStart: null, fixedJson: "{not json" },
    ]);

    const mustFix = await getFace(`${sectionPath("findings")}?severity=must-fix`, db);
    expect(mustFix.status).toBe(200);
    const mustFixBody = (await mustFix.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(mustFixBody.total).toBe(1);
    expect(mustFixBody.items[0]).toMatchObject({ finding_id: "F-1", fix: null });

    const unclassified = await getFace(`${sectionPath("findings")}?unclassified=1`, db);
    expect(unclassified.status).toBe(200);
    const unclassifiedBody = (await unclassified.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(unclassifiedBody.total).toBe(1);
    expect(unclassifiedBody.items[0]).toMatchObject({ finding_id: "F-bad", severity: "", fix: null });

    const nit = await getFace(`${sectionPath("findings")}?severity=nit`, db);
    expect(nit.status).toBe(200);
    expect(await nit.json()).toMatchObject({ items: [], total: 0 });
  });

  test("the catch-all filter selects rows outside the merge-class vocabulary", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFindings(db, [
      { id: "row-1", findingId: "F-1", mergeClass: "must-fix", filePath: null, lineStart: null },
      { id: "row-2", findingId: "F-2", mergeClass: "blocker", filePath: null, lineStart: null },
      { id: "row-3", findingId: "F-3", mergeClass: "critical", filePath: null, lineStart: null },
    ]);

    const body = (await (await getFace(`${sectionPath("findings")}?unclassified=1`, db)).json()) as {
      items: Array<{ finding_id: string }>;
      total: number;
    };
    expect(body.items.map((item) => item.finding_id)).toEqual(["F-3", "F-2"]);
    expect(body.total).toBe(2);

    const asSeverity = await getFace(`${sectionPath("findings")}?severity=other`, db);
    expect(asSeverity.status).toBe(400);
    expect(await asSeverity.json()).toEqual({ error: "invalid severity" });
    const combined = await getFace(`${sectionPath("findings")}?unclassified=1&severity=must-fix`, db);
    expect(combined.status).toBe(400);
    expect(await combined.json()).toEqual({ error: "invalid filter" });
    const malformed = await getFace(`${sectionPath("findings")}?unclassified=yes`, db);
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid filter" });

    const unknownPr = await getFace(
      `/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/widgets/999/findings?unclassified=yes`,
      db,
    );
    expect(unknownPr.status).toBe(404);
    expect(await unknownPr.json()).toEqual({ error: "unknown pull request" });
  });

  test("the failures scope is head by default, all on scope=all, and 400 on any other spelling", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedFailure(db, "fx-head");
    db.raw
      .prepare(
        `INSERT INTO review_failures (id, installation_id, owner, repo, pr_number, head_sha, stage, error, target_id)
         VALUES ('fx-old', 77, 'acme', 'widgets', 131, 'sha-0', 'runner', 'old head timeout', 'target-app-acme')`,
      )
      .run();

    const heads = async (suffix: string) =>
      (await (await getFace(`${sectionPath("failures")}${suffix}`, db)).json()) as {
        items: Array<{ stage: string }>;
        total: number;
      };
    for (const suffix of ["", "?scope=head", "?scope="]) {
      expect(await heads(suffix), suffix).toMatchObject({ total: 1 });
      expect((await heads(suffix)).items[0]?.stage).toBe("sandbox");
    }
    const all = await heads("?scope=all");
    expect(all.total).toBe(2);
    expect(all.items.map((row) => row.stage).sort()).toEqual(["runner", "sandbox"]);

    for (const bad of ["?scope=history", "?scope=ALL", "?scope=0"]) {
      const res = await getFace(`${sectionPath("failures")}${bad}`, db);
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid scope" });
    }
  });

  test("malformed paging is a 400 on every section", async () => {
    const db = await fixture();
    seedInstallation(db);
    for (const section of ["findings", "reviews", "failures"] as const) {
      for (const query of ["limit=abc", "limit=", "limit=1e3", "limit=-1", "offset=-1", "offset=1.5"]) {
        const res = await getFace(`${sectionPath(section)}?${query}`, db);
        expect(res.status, `${section}?${query}`).toBe(400);
      }
    }
  });

  test("an offset past the documented maximum is a 400, not a scan", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedReviews(db, 12);
    const atMax = await getFace(`${sectionPath("reviews")}?offset=100000`, db);
    expect(atMax.status).toBe(200);
    const atMaxPage = (await atMax.json()) as { items: unknown[] };
    expect(atMaxPage.items).toEqual([]);
    const past = await getFace(`${sectionPath("reviews")}?offset=100001`, db);
    expect(past.status).toBe(400);
    expect(await past.json()).toEqual({ error: "invalid paging" });
  });

  test("an out-of-bounds limit is clamped into [1, 50], not rejected", async () => {
    const db = await fixture();
    seedInstallation(db);
    seedReviews(db, 51);
    const floorLimit = await getFace(`${sectionPath("reviews")}?limit=0`, db);
    expect(floorLimit.status).toBe(200);
    const floored = (await floorLimit.json()) as { items: unknown[]; total: number; limit: number };
    expect(floored.items).toHaveLength(1);
    expect(floored.total).toBe(51);
    expect(floored.limit).toBe(1);

    const ceilingLimit = await getFace(`${sectionPath("reviews")}?limit=51`, db);
    expect(ceilingLimit.status).toBe(200);
    const ceilinged = (await ceilingLimit.json()) as { items: unknown[]; total: number; limit: number };
    expect(ceilinged.items).toHaveLength(50);
    expect(ceilinged.total).toBe(51);
    expect(ceilinged.limit).toBe(50);
  });

  test("an unknown PR number → 404", async () => {
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/widgets/999`, await fixture());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown pull request" });
  });

  test("an unknown PR is a 404 on every section path", async () => {
    for (const section of ["findings", "reviews", "failures"] as const) {
      const res = await getFace(
        `/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/widgets/999/${section}`,
        await fixture(),
      );
      expect(res.status, section).toBe(404);
      expect(await res.json()).toEqual({ error: "unknown pull request" });
    }
  });

  test("the number in a repo this App never received → 404, no same-number fallback", async () => {
    const res = await getFace(`/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/gadgets/131`, await fixture());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown pull request" });
  });

  test("a non-numeric number is the same 404 (no number-spelling alias)", async () => {
    for (const number of ["0x1f", "1e3", "1.5"]) {
      const res = await getFace(
        `/dashboard/acme/api/targets/target-app-acme/pull-requests/acme/widgets/${number}`,
        await fixture(),
      );
      expect(res.status, number).toBe(404);
    }
  });

  test("a cross-workspace target → 404 before the PR lookup", async () => {
    const res = await getFace(
      `/dashboard/acme/api/targets/target-app-other/pull-requests/acme/widgets/131`,
      await fixture(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown target" });
  });
});

describe("GET pull-requests — reviewing projection", () => {
  const LIST_PATH = `/dashboard/acme/api/targets/target-app-acme/pull-requests`;

  function lock(db: TestD1, expiresAt: string, headSha = "sha-live", attemptId = "attempt-1"): string {
    const acquiredAt = new Date(Date.now() - 60_000).toISOString();
    db.raw
      .prepare(
        `INSERT INTO review_inflight
           (installation_id, owner, repo, pr_number, workspace_id, attempt_id, head_sha, acquired_at, expires_at)
         VALUES (77, 'acme', 'widgets', 131, 'ws-acme', ?, ?, ?, ?)`,
      )
      .run(attemptId, headSha, acquiredAt, expiresAt);
    return acquiredAt;
  }

  function launch(db: TestD1, attemptId: string): void {
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms, launched_at_ms)
         VALUES (?, 'launched', 1000, 1000)`,
      )
      .run(attemptId);
  }

  function handoff(db: TestD1, attemptId: string, settlingMs: number | null, settledMs: number | null = null): void {
    db.raw
      .prepare(
        `INSERT INTO review_attempt_handoffs
           (delivery_key, attempt_id, payload_json, state, created_ms, updated_ms, deadline_ms, settling_ms, settled_ms)
         VALUES (?, ?, '{}', 'owed', 1000, 1500, 2000, ?, ?)`,
      )
      .run(`key-${attemptId}`, attemptId, settlingMs, settledMs);
  }

  async function listReviewing(db: TestD1) {
    const res = await getFace(LIST_PATH, db);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pull_requests: Array<{ number: number; reviewing: unknown }> };
    return body.pull_requests.find((row) => row.number === 131)?.reviewing;
  }

  async function headReviewing(db: TestD1) {
    const res = await getFace(detailPath, db);
    expect(res.status).toBe(200);
    return ((await res.json()) as { pull_request: { reviewing: unknown } }).pull_request.reviewing;
  }

  test("a live lock reaches both faces as live, carrying its head sha and acquisition time", async () => {
    const db = await fixture();
    seedInstallation(db);
    const acquiredAt = lock(db, new Date(Date.now() + 3_600_000).toISOString());
    const live = { state: "live", head_sha: "sha-live", acquired_at: acquiredAt };
    expect(await listReviewing(db)).toEqual(live);
    expect(await headReviewing(db)).toEqual(live);
  });

  test("a pending unknown settlement holding the slot reads none on both faces", async () => {
    const db = await fixture();
    seedInstallation(db);
    lock(db, new Date(Date.now() + 3_600_000).toISOString(), "sha-live", "attempt-unknown");
    launch(db, "attempt-unknown");
    handoff(db, "attempt-unknown", 1_500);
    expect(await listReviewing(db)).toEqual({ state: "none" });
    expect(await headReviewing(db)).toEqual({ state: "none" });
  });

  test("a healthy in-flight attempt that has not started settling still reads live", async () => {
    const db = await fixture();
    seedInstallation(db);
    const acquiredAt = lock(db, new Date(Date.now() + 3_600_000).toISOString(), "sha-live", "attempt-live");
    launch(db, "attempt-live");
    handoff(db, "attempt-live", null);
    const live = { state: "live", head_sha: "sha-live", acquired_at: acquiredAt };
    expect(await listReviewing(db)).toEqual(live);
    expect(await headReviewing(db)).toEqual(live);
  });

  test("a comment-triggered lock carries no head sha but still reads live", async () => {
    const db = await fixture();
    seedInstallation(db);
    const acquiredAt = lock(db, new Date(Date.now() + 3_600_000).toISOString(), "");
    expect(await listReviewing(db)).toEqual({ state: "live", head_sha: "", acquired_at: acquiredAt });
  });

  test("an expired lock reads none on both faces", async () => {
    const db = await fixture();
    seedInstallation(db);
    lock(db, new Date(Date.now() - 1_000).toISOString());
    expect(await listReviewing(db)).toEqual({ state: "none" });
    expect(await headReviewing(db)).toEqual({ state: "none" });
  });

  test("a failed inflight read reaches both faces as unknown, never none", async () => {
    const db = await fixture();
    seedInstallation(db);
    lock(db, new Date(Date.now() + 3_600_000).toISOString());
    const failing = {
      prepare(sql: string) {
        if (sql.includes("review_inflight")) throw new Error("D1_ERROR: dead binding");
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
      raw: db.raw,
    };
    expect(await listReviewing(failing as unknown as TestD1)).toEqual({ state: "unknown" });
    expect(await headReviewing(failing as unknown as TestD1)).toEqual({ state: "unknown" });
  });
});
