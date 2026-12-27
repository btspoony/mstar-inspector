import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "finding", "feedback", "routes", "session", "32b!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const CACHE_CONTROL = "private, no-store";
const TARGET_ACME = "target-acme";
const TARGET_OTHER = "target-other";

function envFor(db: TestD1): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    DB: db,
  } as unknown as Env);
}

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    id,
    login,
    new Date().toISOString(),
  );
  return id;
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  seed(
    db,
    "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    id,
    slug,
    slug,
    new Date().toISOString(),
  );
}

function seedMembership(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    userId,
    role,
    new Date().toISOString(),
  );
}

function seedPublication(
  db: TestD1,
  id: string,
  appId: string,
  owner: string,
  repo: string,
  prNumber: number,
): void {
  seed(
    db,
    `INSERT INTO review_publications
       (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
     VALUES (?, ?, 77, ?, ?, ?, 'sha-1', 'review', 'applied', '{}', 1, 1)`,
    id,
    appId,
    owner,
    repo,
    prNumber,
  );
}

function seedFinding(
  db: TestD1,
  input: {
    id: string;
    appId: string;
    publicationId: string;
    owner: string;
    repo: string;
    prNumber: number;
    targetId: string;
    findingId: string;
    category: string;
    filePath: string;
    mergeClass: string;
  },
): void {
  seed(
    db,
    `INSERT INTO review_findings
       (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
        first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
        first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
     VALUES (?, ?, 77, ?, ?, ?, ?, ?, ?, ?, 'sha-1', 'sha-1', 1, 1, 'open', 1, 1, ?)`,
    input.id,
    input.appId,
    input.owner,
    input.repo,
    input.prNumber,
    input.findingId,
    JSON.stringify({
      title: `Finding ${input.findingId}`,
      body: "",
      filePath: input.filePath,
      lineStart: 1,
      lineEnd: 2,
      mergeClass: input.mergeClass,
      category: input.category,
      fingerprintHint: null,
    }),
    input.publicationId,
    input.publicationId,
    input.targetId,
  );
}

async function fixture(): Promise<TestD1> {
  const db = createMigratedTestD1();
  const owner = seedUser(db, "owner-user");
  const admin = seedUser(db, "admin-user");
  const member = seedUser(db, "member-user");
  seedUser(db, "outsider-user");
  const otherOwner = seedUser(db, "other-owner");
  seedWorkspace(db, "ws-acme", "acme");
  seedWorkspace(db, "ws-other", "other");
  seedMembership(db, "ws-acme", owner, "owner");
  seedMembership(db, "ws-acme", admin, "admin");
  seedMembership(db, "ws-acme", member, "member");
  seedMembership(db, "ws-other", otherOwner, "owner");
  seedBot(db, "bot-acme", 9101, { workspaceId: "ws-acme" });
  seedBot(db, "bot-other", 9102, { workspaceId: "ws-other" });
  seedTarget(db, "bot-acme", {
    id: TARGET_ACME,
    workspaceId: "ws-acme",
    repoOwner: "acme",
    repoName: "widgets",
  });
  seedTarget(db, "bot-other", {
    id: TARGET_OTHER,
    workspaceId: "ws-other",
    repoOwner: "other",
    repoName: "repo",
  });
  const store = createReviewBotsStore(db);
  await store.upsertPullRequest({
    appId: "bot-acme",
    targetId: TARGET_ACME,
    owner: "acme",
    repo: "widgets",
    prNumber: 131,
    title: "Add a thing",
    state: "open",
    headSha: "sha-1",
  });
  await store.upsertPullRequest({
    appId: "bot-other",
    targetId: TARGET_OTHER,
    owner: "other",
    repo: "repo",
    prNumber: 7,
    title: "Other PR",
    state: "open",
    headSha: "sha-other",
  });
  seedPublication(db, "pub-acme", "bot-acme", "acme", "widgets", 131);
  seedPublication(db, "pub-other", "bot-other", "other", "repo", 7);
  seedFinding(db, {
    id: "rf-acme-1",
    appId: "bot-acme",
    publicationId: "pub-acme",
    owner: "acme",
    repo: "widgets",
    prNumber: 131,
    targetId: TARGET_ACME,
    findingId: "F-1",
    category: "logic",
    filePath: "src/app.ts",
    mergeClass: "should-fix",
  });
  seedFinding(db, {
    id: "rf-other-1",
    appId: "bot-other",
    publicationId: "pub-other",
    owner: "other",
    repo: "repo",
    prNumber: 7,
    targetId: TARGET_OTHER,
    findingId: "F-OTHER",
    category: "style",
    filePath: "src/other.ts",
    mergeClass: "nit",
  });
  return db;
}

async function request(
  db: TestD1,
  method: "GET" | "POST" | "DELETE",
  path: string,
  login: string | null,
  body?: string,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(new Request(`https://worker.local${path}`, { method, headers, body }), envFor(db));
}

function expectNoStore(res: Response): void {
  expect(res.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
}

const findingsPath = (ref: string, targetId: string) =>
  `/dashboard/${ref}/api/targets/${targetId}/pull-requests/acme/widgets/131/findings`;
const workspaceFindingsPath = (ref: string) =>
  `/dashboard/${ref}/api/pull-requests/acme/widgets/131/findings`;
const workspaceFeedbackPath = (ref: string) =>
  `/dashboard/${ref}/api/pull-requests/acme/widgets/131/feedback`;
const targetFeedbackPath = (ref: string, targetId: string) =>
  `/dashboard/${ref}/api/targets/${targetId}/pull-requests/acme/widgets/131/feedback`;
const feedbackWritePath = (ref: string, reviewFindingId: string) =>
  `/dashboard/${ref}/api/findings/${reviewFindingId}/feedback`;
const workspaceCandidatesPath = (ref: string) => `/dashboard/${ref}/api/feedback/candidates`;
const targetCandidatesPath = (ref: string, targetId: string) =>
  `/dashboard/${ref}/api/targets/${targetId}/feedback/candidates`;
const promotePath = (ref: string) => `/dashboard/${ref}/api/feedback/promote`;

async function recordFeedback(
  db: TestD1,
  ref: string,
  login: string,
  reviewFindingId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await request(db, "POST", feedbackWritePath(ref, reviewFindingId), login, JSON.stringify(payload));
  expect(res.status).toBe(200);
  expectNoStore(res);
  const body = (await res.json()) as { feedback: Record<string, unknown> };
  return body.feedback;
}

describe("findings projection", () => {
  test("findings response items carry review_finding_id equal to the seeded review_findings.id", async () => {
    const db = await fixture();
    for (const path of [findingsPath("acme", TARGET_ACME), workspaceFindingsPath("acme")]) {
      const res = await request(db, "GET", path, "owner-user");
      expect(res.status).toBe(200);
      expectNoStore(res);
      const body = (await res.json()) as { items: Array<Record<string, unknown>> };
      expect(body.items).toHaveLength(1);
      expect(body.items[0]).toMatchObject({
        review_finding_id: "rf-acme-1",
        finding_id: "F-1",
        severity: "should-fix",
        title: "Finding F-1",
        file_path: "src/app.ts",
      });
    }
  });
});

describe("GET feedback routes", () => {
  test("workspace and target scopes return { items } with the no-store header", async () => {
    const db = await fixture();
    const emptyWorkspace = await request(db, "GET", workspaceFeedbackPath("acme"), "owner-user");
    expect(emptyWorkspace.status).toBe(200);
    expectNoStore(emptyWorkspace);
    expect(await emptyWorkspace.json()).toEqual({ items: [] });

    const emptyTarget = await request(db, "GET", targetFeedbackPath("acme", TARGET_ACME), "admin-user");
    expect(emptyTarget.status).toBe(200);
    expectNoStore(emptyTarget);
    expect(await emptyTarget.json()).toEqual({ items: [] });

    await recordFeedback(db, "acme", "owner-user", "rf-acme-1", { signal: "false_positive", note: "not a bug" });

    const workspace = await request(db, "GET", workspaceFeedbackPath("acme"), "owner-user");
    expect(workspace.status).toBe(200);
    expectNoStore(workspace);
    const workspaceBody = (await workspace.json()) as { items: Array<Record<string, unknown>> };
    expect(workspaceBody.items).toHaveLength(1);
    expect(workspaceBody.items[0]).toMatchObject({
      reviewFindingId: "rf-acme-1",
      signal: "false_positive",
      note: "not a bug",
      workspaceId: "ws-acme",
      targetId: TARGET_ACME,
      owner: "acme",
      repo: "widgets",
      prNumber: 131,
    });

    const target = await request(db, "GET", targetFeedbackPath("acme", TARGET_ACME), "admin-user");
    expect(target.status).toBe(200);
    expectNoStore(target);
    const targetBody = (await target.json()) as { items: Array<Record<string, unknown>> };
    expect(targetBody.items).toHaveLength(1);
    expect(targetBody.items[0]).toMatchObject({ reviewFindingId: "rf-acme-1", signal: "false_positive" });
  });

  test("non-manager is forbidden and unknown or foreign targets are 404", async () => {
    const db = await fixture();
    for (const path of [
      workspaceFeedbackPath("acme"),
      targetFeedbackPath("acme", TARGET_ACME),
    ]) {
      const forbidden = await request(db, "GET", path, "member-user");
      expect(forbidden.status).toBe(403);
      expectNoStore(forbidden);
      expect(await forbidden.json()).toEqual({ error: "forbidden" });
    }

    for (const targetId of ["target-missing", TARGET_OTHER]) {
      const res = await request(db, "GET", targetFeedbackPath("acme", targetId), "owner-user");
      expect(res.status).toBe(404);
      expectNoStore(res);
      expect(await res.json()).toEqual({ error: "unknown target" });
    }

    const unknownPr = await request(
      db,
      "GET",
      `/dashboard/acme/api/targets/${TARGET_ACME}/pull-requests/acme/widgets/abc/feedback`,
      "owner-user",
    );
    expect(unknownPr.status).toBe(404);
    expectNoStore(unknownPr);
    expect(await unknownPr.json()).toEqual({ error: "unknown pull request" });
  });

  test("workspace isolation keeps another workspace's feedback out of the list", async () => {
    const db = await fixture();
    await recordFeedback(db, "other", "other-owner", "rf-other-1", { signal: "false_positive" });

    const acmeList = await request(db, "GET", workspaceFeedbackPath("acme"), "owner-user");
    expect(acmeList.status).toBe(200);
    expectNoStore(acmeList);
    expect(await acmeList.json()).toEqual({ items: [] });

    const otherPr = await request(
      db,
      "GET",
      "/dashboard/acme/api/pull-requests/other/repo/7/feedback",
      "owner-user",
    );
    expect(otherPr.status).toBe(200);
    expectNoStore(otherPr);
    expect(await otherPr.json()).toEqual({ items: [] });

    const otherList = await request(
      db,
      "GET",
      "/dashboard/other/api/pull-requests/other/repo/7/feedback",
      "other-owner",
    );
    expect(otherList.status).toBe(200);
    expectNoStore(otherList);
    const otherBody = (await otherList.json()) as { items: Array<Record<string, unknown>> };
    expect(otherBody.items).toHaveLength(1);
    expect(otherBody.items[0]).toMatchObject({ reviewFindingId: "rf-other-1" });
  });
});

describe("POST feedback route", () => {
  test("creates then updates feedback and returns { feedback }", async () => {
    const db = await fixture();
    const created = await request(
      db,
      "POST",
      feedbackWritePath("acme", "rf-acme-1"),
      "owner-user",
      JSON.stringify({ signal: "false_positive", note: "  not a bug  " }),
    );
    expect(created.status).toBe(200);
    expectNoStore(created);
    const createdBody = (await created.json()) as { feedback: Record<string, unknown> };
    expect(createdBody.feedback).toMatchObject({
      workspaceId: "ws-acme",
      targetId: TARGET_ACME,
      reviewFindingId: "rf-acme-1",
      owner: "acme",
      repo: "widgets",
      prNumber: 131,
      findingId: "F-1",
      signal: "false_positive",
      note: "not a bug",
      category: "logic",
      filePath: "src/app.ts",
      mergeClass: "should-fix",
      createdBy: "owner-user",
      updatedBy: "owner-user",
      promotedAt: null,
    });

    const updated = await request(
      db,
      "POST",
      feedbackWritePath("acme", "rf-acme-1"),
      "admin-user",
      JSON.stringify({ signal: "helpful" }),
    );
    expect(updated.status).toBe(200);
    expectNoStore(updated);
    const updatedBody = (await updated.json()) as { feedback: Record<string, unknown> };
    expect(updatedBody.feedback).toMatchObject({
      id: createdBody.feedback.id,
      signal: "helpful",
      note: null,
      createdBy: "owner-user",
      updatedBy: "admin-user",
    });

    const rows = db.raw.query("SELECT count(*) AS n FROM finding_feedback").get() as { n: number };
    expect(rows.n).toBe(1);
  });

  test("rejects invalid signal, note, JSON, and body shapes with 400", async () => {
    const db = await fixture();
    const path = feedbackWritePath("acme", "rf-acme-1");
    const cases: Array<[string, string]> = [
      [JSON.stringify({ signal: "bogus" }), "signal"],
      [JSON.stringify({ signal: 42 }), "signal"],
      [JSON.stringify({}), "signal"],
      [JSON.stringify({ signal: "helpful", note: 42 }), "invalid note"],
      [JSON.stringify({ signal: "helpful", note: "x".repeat(501) }), "note"],
    ];
    for (const [body, expectedError] of cases) {
      const res = await request(db, "POST", path, "owner-user", body);
      expect(res.status, body).toBe(400);
      expectNoStore(res);
      const err = (await res.json()) as { error: string };
      expect(err.error).toContain(expectedError);
    }

    const invalidJson = await request(db, "POST", path, "owner-user", "{not-json");
    expect(invalidJson.status).toBe(400);
    expectNoStore(invalidJson);
    expect(await invalidJson.json()).toEqual({ error: "invalid JSON body" });

    const arrayBody = await request(db, "POST", path, "owner-user", JSON.stringify(["x"]));
    expect(arrayBody.status).toBe(400);
    expectNoStore(arrayBody);
    expect(await arrayBody.json()).toEqual({ error: "invalid body" });

    const rows = db.raw.query("SELECT count(*) AS n FROM finding_feedback").get() as { n: number };
    expect(rows.n).toBe(0);
  });

  test("unknown and foreign findings are 404 and non-managers are 403", async () => {
    const db = await fixture();
    for (const reviewFindingId of ["rf-missing", "rf-other-1"]) {
      const res = await request(
        db,
        "POST",
        feedbackWritePath("acme", reviewFindingId),
        "owner-user",
        JSON.stringify({ signal: "helpful" }),
      );
      expect(res.status).toBe(404);
      expectNoStore(res);
      expect(await res.json()).toEqual({ error: "not found" });
    }

    const forbidden = await request(
      db,
      "POST",
      feedbackWritePath("acme", "rf-acme-1"),
      "member-user",
      JSON.stringify({ signal: "helpful" }),
    );
    expect(forbidden.status).toBe(403);
    expectNoStore(forbidden);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    const rows = db.raw.query("SELECT count(*) AS n FROM finding_feedback").get() as { n: number };
    expect(rows.n).toBe(0);
  });
});

describe("DELETE feedback route", () => {
  test("returns { deleted: true } then { deleted: false }", async () => {
    const db = await fixture();
    await recordFeedback(db, "acme", "owner-user", "rf-acme-1", { signal: "helpful" });

    const first = await request(db, "DELETE", feedbackWritePath("acme", "rf-acme-1"), "owner-user");
    expect(first.status).toBe(200);
    expectNoStore(first);
    expect(await first.json()).toEqual({ deleted: true });

    const second = await request(db, "DELETE", feedbackWritePath("acme", "rf-acme-1"), "owner-user");
    expect(second.status).toBe(200);
    expectNoStore(second);
    expect(await second.json()).toEqual({ deleted: false });
  });

  test("non-manager is 403 and another workspace's feedback is untouched", async () => {
    const db = await fixture();
    await recordFeedback(db, "other", "other-owner", "rf-other-1", { signal: "helpful" });

    const forbidden = await request(db, "DELETE", feedbackWritePath("acme", "rf-acme-1"), "member-user");
    expect(forbidden.status).toBe(403);
    expectNoStore(forbidden);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    const foreign = await request(db, "DELETE", feedbackWritePath("acme", "rf-other-1"), "owner-user");
    expect(foreign.status).toBe(200);
    expectNoStore(foreign);
    expect(await foreign.json()).toEqual({ deleted: false });

    const otherList = await request(
      db,
      "GET",
      "/dashboard/other/api/pull-requests/other/repo/7/feedback",
      "other-owner",
    );
    const otherBody = (await otherList.json()) as { items: Array<Record<string, unknown>> };
    expect(otherBody.items).toHaveLength(1);
  });
});

describe("GET feedback candidates routes", () => {
  test("workspace and target scopes return { path_ignore, custom_rule } candidates", async () => {
    const db = await fixture();
    await recordFeedback(db, "acme", "owner-user", "rf-acme-1", {
      signal: "false_positive",
      note: "wrong here",
    });

    for (const [path, login] of [
      [workspaceCandidatesPath("acme"), "owner-user"],
      [targetCandidatesPath("acme", TARGET_ACME), "admin-user"],
    ] as const) {
      const res = await request(db, "GET", path, login);
      expect(res.status).toBe(200);
      expectNoStore(res);
      const body = (await res.json()) as {
        path_ignore: Array<Record<string, unknown>>;
        custom_rule: Array<Record<string, unknown>>;
      };
      expect(body.path_ignore).toHaveLength(1);
      expect(body.path_ignore[0]).toMatchObject({
        kind: "path_ignore",
        key: "src/app.ts",
        filePath: "src/app.ts",
        count: 1,
      });
      expect(body.custom_rule).toHaveLength(1);
      expect(body.custom_rule[0]).toMatchObject({
        kind: "custom_rule",
        category: "logic",
        mergeClass: "should-fix",
        count: 1,
        sampleNotes: ["wrong here"],
        draftRuleText:
          'Stop flagging "logic" findings of merge class should-fix unless they introduce a concrete defect.',
      });
    }
  });

  test("honors limit, rejects invalid limit, and gates non-managers", async () => {
    const db = await fixture();
    await recordFeedback(db, "acme", "owner-user", "rf-acme-1", { signal: "false_positive" });

    const limited = await request(db, "GET", `${workspaceCandidatesPath("acme")}?limit=1`, "owner-user");
    expect(limited.status).toBe(200);
    expectNoStore(limited);
    const limitedBody = (await limited.json()) as {
      path_ignore: unknown[];
      custom_rule: unknown[];
    };
    expect(limitedBody.path_ignore.length).toBeLessThanOrEqual(1);
    expect(limitedBody.custom_rule.length).toBeLessThanOrEqual(1);

    for (const raw of ["abc", "", "-1", "1.5", "99999999999999999999"]) {
      const res = await request(
        db,
        "GET",
        `${workspaceCandidatesPath("acme")}?limit=${raw}`,
        "owner-user",
      );
      expect(res.status, raw).toBe(400);
      expectNoStore(res);
      expect(await res.json()).toEqual({ error: "invalid limit" });

      const targetRes = await request(
        db,
        "GET",
        `${targetCandidatesPath("acme", TARGET_ACME)}?limit=${raw}`,
        "owner-user",
      );
      expect(targetRes.status, raw).toBe(400);
      expectNoStore(targetRes);
      expect(await targetRes.json()).toEqual({ error: "invalid limit" });
    }

    for (const path of [
      workspaceCandidatesPath("acme"),
      targetCandidatesPath("acme", TARGET_ACME),
    ]) {
      const forbidden = await request(db, "GET", path, "member-user");
      expect(forbidden.status).toBe(403);
      expectNoStore(forbidden);
      expect(await forbidden.json()).toEqual({ error: "forbidden" });
    }
  });
});

describe("POST feedback promote route", () => {
  test("promotes workspace and target rules and returns { value, feedback_updated, rules }", async () => {
    const db = await fixture();
    const feedback = await recordFeedback(db, "acme", "owner-user", "rf-acme-1", {
      signal: "false_positive",
    });

    const workspace = await request(
      db,
      "POST",
      promotePath("acme"),
      "owner-user",
      JSON.stringify({
        scope: "workspace",
        kind: "custom_rule",
        value: "  Stop flagging logic findings.  ",
        feedback_ids: [feedback.id],
      }),
    );
    expect(workspace.status).toBe(200);
    expectNoStore(workspace);
    expect(await workspace.json()).toEqual({
      value: "Stop flagging logic findings.",
      feedback_updated: 1,
      rules: {
        customRules: "Stop flagging logic findings.",
        pathIgnoreGlobs: [],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });

    const feedbackList = await request(db, "GET", workspaceFeedbackPath("acme"), "owner-user");
    const feedbackBody = (await feedbackList.json()) as { items: Array<Record<string, unknown>> };
    expect(feedbackBody.items[0]).toMatchObject({
      id: feedback.id,
      promotedKind: "custom_rule",
      promotedValue: "Stop flagging logic findings.",
      promotedScope: "workspace",
    });
    expect(feedbackBody.items[0]?.promotedAt).not.toBeNull();

    const target = await request(
      db,
      "POST",
      promotePath("acme"),
      "admin-user",
      JSON.stringify({
        scope: "target",
        target_id: TARGET_ACME,
        kind: "path_ignore",
        value: "src/generated/**",
        feedback_ids: [],
      }),
    );
    expect(target.status).toBe(200);
    expectNoStore(target);
    expect(await target.json()).toEqual({
      value: "src/generated/**",
      feedback_updated: 0,
      rules: {
        customRules: "Stop flagging logic findings.",
        pathIgnoreGlobs: ["src/generated/**"],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });
  });

  test("maps invalid input to 400, missing or foreign targets to 404, and non-managers to 403", async () => {
    const db = await fixture();
    const valid = {
      scope: "workspace",
      kind: "custom_rule",
      value: "Rule text",
      feedback_ids: [],
    };

    for (const [body, expectedError] of [
      [{ ...valid, scope: "bogus" }, "scope"],
      [{ ...valid, kind: "bogus" }, "kind"],
      [{ ...valid, value: "   " }, "value"],
      [{ ...valid, feedback_ids: [42] }, "feedbackIds"],
    ] as const) {
      const res = await request(db, "POST", promotePath("acme"), "owner-user", JSON.stringify(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expectNoStore(res);
      const err = (await res.json()) as { error: string };
      expect(err.error).toContain(expectedError);
    }

    const nonArray = await request(
      db,
      "POST",
      promotePath("acme"),
      "owner-user",
      JSON.stringify({ ...valid, feedback_ids: "not-an-array" }),
    );
    expect(nonArray.status).toBe(400);
    expectNoStore(nonArray);
    expect(await nonArray.json()).toEqual({ error: "feedback_ids must be an array of strings" });

    const invalidJson = await request(db, "POST", promotePath("acme"), "owner-user", "{not-json");
    expect(invalidJson.status).toBe(400);
    expectNoStore(invalidJson);
    expect(await invalidJson.json()).toEqual({ error: "invalid JSON body" });

    const arrayBody = await request(db, "POST", promotePath("acme"), "owner-user", JSON.stringify([]));
    expect(arrayBody.status).toBe(400);
    expectNoStore(arrayBody);
    expect(await arrayBody.json()).toEqual({ error: "invalid body" });

    for (const targetId of [undefined, "target-missing", TARGET_OTHER]) {
      const res = await request(
        db,
        "POST",
        promotePath("acme"),
        "owner-user",
        JSON.stringify({
          scope: "target",
          ...(targetId !== undefined ? { target_id: targetId } : {}),
          kind: "custom_rule",
          value: "Target rule",
          feedback_ids: [],
        }),
      );
      expect(res.status, String(targetId)).toBe(404);
      expectNoStore(res);
      expect(await res.json()).toEqual({ error: "not found" });
    }

    const forbidden = await request(
      db,
      "POST",
      promotePath("acme"),
      "member-user",
      JSON.stringify(valid),
    );
    expect(forbidden.status).toBe(403);
    expectNoStore(forbidden);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });
  });
});
