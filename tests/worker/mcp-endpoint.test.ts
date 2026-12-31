import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { deleteWorkspace } from "../../src/dashboard/workspace-store";
import {
  mintWorkspaceMcpToken,
  revokeWorkspaceMcpToken,
} from "../../src/store/workspace-mcp-tokens";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedBot, seedTarget, syncSplitPair, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";

const MASTER_KEY = btoa("0123456789abcdef0123456789abcdef");
const EXPECTED_WWW_AUTHENTICATE = 'Bearer resource_metadata="https://worker.local/.well-known/oauth-protected-resource/mcp"';
const WORKSPACE_A = "ws-a";
const WORKSPACE_B = "ws-b";
const TARGET_A_WIDGETS = "target-a-widgets";
const TARGET_A_PORTAL = "target-a-portal";
const TARGET_A_DELETED = "target-a-deleted";
const TARGET_B_LIB = "target-b-lib";
const NOW_MS = Date.now();
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

type RpcBody = {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};

type ToolCallBody = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: "test-mcp-endpoint-session-32-bytes!",
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    DB: db,
    ...overrides,
  } as unknown as Env);
}

function seedWorkspace(db: TestD1, id: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, '2026-10-01T00:00:00.000Z', NULL)",
    )
    .run(id, id, id);
}

function seedPullRequest(
  db: TestD1,
  row: {
    id: string;
    appId: string;
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
    title: string;
    headSha: string;
    lastSeenAt: string;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO pull_requests
         (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    )
    .run(
      row.id,
      row.appId,
      row.targetId,
      row.owner,
      row.repo,
      row.prNumber,
      row.title,
      row.headSha,
      "2026-12-20T00:00:00.000Z",
      row.lastSeenAt,
    );
}

function seedReview(
  db: TestD1,
  row: {
    id: string;
    appId: string;
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    reviewedAt: string;
    verdict: string;
    summaryMd: string;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO reviews
         (id, installation_id, owner, repo, pr_number, head_sha, reviewed_at, verdict, summary_md, envelope, app_id, target_id)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
    )
    .run(
      row.id,
      row.owner,
      row.repo,
      row.prNumber,
      row.headSha,
      row.reviewedAt,
      row.verdict,
      row.summaryMd,
      row.appId,
      row.targetId,
    );
}

function seedFinding(
  db: TestD1,
  row: {
    id: string;
    appId: string;
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
    findingId: string;
    state: "open" | "addressed" | "dismissed";
    createdMs: number;
    original: {
      title: string;
      body: string;
      filePath: string | null;
      lineStart: number | null;
      lineEnd: number | null;
      mergeClass: string;
      category: string | null;
      fingerprintHint: string | null;
    };
  },
): void {
  const publicationId = `pub-${row.id}`;
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase, payload_json, created_ms, updated_ms)
       VALUES (?, ?, 1, ?, ?, ?, ?, 'review', 'applied', '{}', 1, 1)`,
    )
    .run(publicationId, row.appId, row.owner, row.repo, row.prNumber, `sha-${row.id}`);
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'sha', 'sha', 1, 2, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.appId,
      row.owner,
      row.repo,
      row.prNumber,
      row.findingId,
      JSON.stringify(row.original),
      publicationId,
      publicationId,
      row.state,
      row.createdMs,
      row.createdMs,
      row.targetId,
    );
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  seedWorkspace(db, WORKSPACE_A);
  seedWorkspace(db, WORKSPACE_B);
  seedBot(db, "bot-a", 8101, { workspaceId: WORKSPACE_A });
  seedBot(db, "bot-b", 8102, { workspaceId: WORKSPACE_B });
  syncSplitPair(db);

  seedTarget(db, "bot-a", {
    id: TARGET_A_WIDGETS,
    workspaceId: WORKSPACE_A,
    name: "widgets",
    repoId: 9101,
    repoOwner: "acme",
    repoName: "widgets",
  });
  seedTarget(db, "bot-a", {
    id: TARGET_A_PORTAL,
    workspaceId: WORKSPACE_A,
    name: "portal",
    repoId: 9102,
    repoOwner: "acme",
    repoName: "portal",
  });
  seedTarget(db, "bot-a", {
    id: TARGET_A_DELETED,
    workspaceId: WORKSPACE_A,
    name: "deleted",
    repoId: 9103,
    repoOwner: "acme",
    repoName: "deleted",
  });
  db.raw
    .prepare("UPDATE review_targets SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
    .run(TARGET_A_DELETED);
  seedTarget(db, "bot-b", {
    id: TARGET_B_LIB,
    workspaceId: WORKSPACE_B,
    name: "lib",
    repoId: 9104,
    repoOwner: "other",
    repoName: "lib",
  });

  seedPullRequest(db, {
    id: "pr-a-1",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    title: "Widgets one",
    headSha: "sha-w1",
    lastSeenAt: "2026-12-24T00:00:00.000Z",
  });
  seedPullRequest(db, {
    id: "pr-a-2",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 2,
    title: "Widgets two",
    headSha: "sha-w2",
    lastSeenAt: "2026-12-25T00:00:00.000Z",
  });
  seedPullRequest(db, {
    id: "pr-a-5",
    appId: "bot-a",
    targetId: TARGET_A_PORTAL,
    owner: "acme",
    repo: "portal",
    prNumber: 5,
    title: "Portal five",
    headSha: "sha-p5",
    lastSeenAt: "2026-12-23T00:00:00.000Z",
  });
  seedPullRequest(db, {
    id: "pr-a-deleted",
    appId: "bot-a",
    targetId: TARGET_A_DELETED,
    owner: "acme",
    repo: "deleted",
    prNumber: 7,
    title: "Deleted target PR",
    headSha: "sha-d7",
    lastSeenAt: "2026-12-26T00:00:00.000Z",
  });
  seedPullRequest(db, {
    id: "pr-b-9",
    appId: "bot-b",
    targetId: TARGET_B_LIB,
    owner: "other",
    repo: "lib",
    prNumber: 9,
    title: "Lib nine",
    headSha: "sha-l9",
    lastSeenAt: "2026-12-22T00:00:00.000Z",
  });

  seedReview(db, {
    id: "review-w1-r1",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    headSha: "sha-w1-r1",
    reviewedAt: new Date(NOW_MS - 2 * HOUR_MS).toISOString(),
    verdict: "needs fixes",
    summaryMd: "first summary",
  });
  seedReview(db, {
    id: "review-w1-r2",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    headSha: "sha-w1-r2",
    reviewedAt: new Date(NOW_MS - HOUR_MS).toISOString(),
    verdict: "ship it",
    summaryMd: "second summary",
  });
  seedReview(db, {
    id: "review-b1",
    appId: "bot-b",
    targetId: TARGET_B_LIB,
    owner: "other",
    repo: "lib",
    prNumber: 9,
    headSha: "sha-l9",
    reviewedAt: new Date(NOW_MS - 30 * MINUTE_MS).toISOString(),
    verdict: "comment",
    summaryMd: "lib summary",
  });

  seedFinding(db, {
    id: "rf-a1",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    findingId: "F-A1",
    state: "open",
    createdMs: NOW_MS - 4000,
    original: {
      title: "Fix crash",
      body: "Guard null input",
      filePath: "src/app.ts",
      lineStart: 42,
      lineEnd: 44,
      mergeClass: "must-fix",
      category: "bug",
      fingerprintHint: null,
    },
  });
  seedFinding(db, {
    id: "rf-a2",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    findingId: "F-A2",
    state: "addressed",
    createdMs: NOW_MS - 3000,
    original: {
      title: "Rename variable",
      body: "Rename x to count",
      filePath: "src/rename.ts",
      lineStart: 7,
      lineEnd: 7,
      mergeClass: "should-fix",
      category: "clarity",
      fingerprintHint: null,
    },
  });
  seedFinding(db, {
    id: "rf-a3",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    findingId: "F-A3",
    state: "open",
    createdMs: NOW_MS - 2000,
    original: {
      title: "Style nit",
      body: "Fix spacing",
      filePath: "src/style.ts",
      lineStart: 3,
      lineEnd: 3,
      mergeClass: "nit",
      category: "style",
      fingerprintHint: null,
    },
  });
  seedFinding(db, {
    id: "rf-a4",
    appId: "bot-a",
    targetId: TARGET_A_PORTAL,
    owner: "acme",
    repo: "portal",
    prNumber: 5,
    findingId: "F-A4",
    state: "open",
    createdMs: NOW_MS - 1000,
    original: {
      title: "Portal finding",
      body: "Handle portal edge",
      filePath: "src/portal.ts",
      lineStart: 10,
      lineEnd: 12,
      mergeClass: "should-fix",
      category: "bug",
      fingerprintHint: null,
    },
  });
  seedFinding(db, {
    id: "rf-a5",
    appId: "bot-a",
    targetId: TARGET_A_DELETED,
    owner: "acme",
    repo: "deleted",
    prNumber: 7,
    findingId: "F-A5",
    state: "open",
    createdMs: NOW_MS - 500,
    original: {
      title: "Deleted target finding",
      body: "Must never surface",
      filePath: "src/deleted.ts",
      lineStart: 1,
      lineEnd: 1,
      mergeClass: "must-fix",
      category: "bug",
      fingerprintHint: null,
    },
  });
  seedFinding(db, {
    id: "rf-b1",
    appId: "bot-b",
    targetId: TARGET_B_LIB,
    owner: "other",
    repo: "lib",
    prNumber: 9,
    findingId: "F-B1",
    state: "open",
    createdMs: NOW_MS - 6000,
    original: {
      title: "Lib secret",
      body: "B only finding",
      filePath: "lib/b.ts",
      lineStart: 5,
      lineEnd: 6,
      mergeClass: "must-fix",
      category: "bug",
      fingerprintHint: null,
    },
  });
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.route.workflow', 'on', datetime('now'))",
    )
    .run();
  return db;
}

async function mintToken(
  db: TestD1,
  workspaceId: string,
  label = "test-token",
  scopes?: readonly string[],
): Promise<{ id: string; secret: string }> {
  const minted = await mintWorkspaceMcpToken(db, {
    workspaceId,
    label,
    createdBy: "owner",
    now: new Date().toISOString(),
    masterKey: MASTER_KEY,
    ...(scopes === undefined ? {} : { scopes }),
  });
  if (minted.kind !== "ok") throw new Error(`mint failed: ${minted.kind}`);
  return { id: minted.token.id, secret: minted.secret };
}

function countOf(db: TestD1, table: string): number {
  const row: unknown = db.raw.query(`SELECT COUNT(*) AS count FROM ${table}`).get();
  if (row === null || typeof row !== "object" || !("count" in row) || typeof row.count !== "number") {
    throw new Error(`unexpected count row for ${table}`);
  }
  return row.count;
}

function tokenLastUsedAt(db: TestD1, id: string): string | null {
  const row: unknown = db.raw
    .query("SELECT last_used_at FROM workspace_mcp_tokens WHERE id = ?")
    .get(id);
  if (row === null || typeof row !== "object" || !("last_used_at" in row)) return null;
  return typeof row.last_used_at === "string" ? row.last_used_at : null;
}

function seedRerunInstallation(
  db: TestD1,
  appId: string,
  workspaceId: string,
  installationId: number,
  accountLogin = "acme",
): void {
  db.raw
    .prepare(
      "INSERT OR IGNORE INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, datetime('now'))",
    )
    .run(appId, workspaceId);
  db.raw
    .prepare(
      "INSERT OR IGNORE INTO app_install_bots (github_app_id, workspace_id, position, bot_id) VALUES (?, ?, 1, ?)",
    )
    .run(appId, workspaceId, appId);
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
       VALUES (?, ?, ?, ?, datetime('now'), ?, NULL)`,
    )
    .run(`inst-${appId}-${installationId}`, appId, installationId, accountLogin, workspaceId);
  db.raw
    .prepare(
      "INSERT OR IGNORE INTO workspace_installations (app_id, installation_id, workspace_id, installed_at) VALUES (?, ?, ?, datetime('now'))",
    )
    .run(appId, installationId, workspaceId);
}

async function postMcp(
  db: TestD1,
  token: string | null,
  body: unknown,
  options: {
    path?: string;
    rawBody?: string;
    headers?: Record<string, string>;
    env?: Partial<Env>;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(options.headers ?? {}) };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const payload = options.rawBody !== undefined ? options.rawBody : JSON.stringify(body);
  return worker.fetch(
    new Request(`https://worker.local${options.path ?? "/mcp"}`, { method: "POST", headers, body: payload }),
    envFor(db, options.env),
  );
}

async function rpc(
  db: TestD1,
  token: string,
  method: string,
  params?: unknown,
  id: number | string = 1,
): Promise<{ res: Response; body: RpcBody }> {
  const res = await postMcp(db, token, {
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });
  return { res, body: (await res.json()) as RpcBody };
}

async function callTool<T>(
  db: TestD1,
  token: string,
  name: string,
  args: unknown = {},
): Promise<{ res: Response; body: RpcBody; result: ToolCallBody; text: string; payload: T }> {
  const { res, body } = await rpc(db, token, "tools/call", { name, arguments: args });
  const result = body.result as ToolCallBody;
  const text = result.content[0]?.text ?? "";
  return { res, body, result, text, payload: (result.isError === true ? undefined : JSON.parse(text)) as T };
}

async function sendMethod(db: TestD1, method: string, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return worker.fetch(new Request(`https://worker.local${path}`, { method, headers }), envFor(db));
}

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      keys.push(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

describe("/mcp authentication", () => {
  test("missing, non-Bearer, forged, and revoked tokens all answer 401 JSON with WWW-Authenticate", async () => {
    const db = fixture();
    const revoked = await mintToken(db, WORKSPACE_A, "revoked-token");
    const revokedResult = await revokeWorkspaceMcpToken(db, {
      workspaceId: WORKSPACE_A,
      id: revoked.id,
      revokedBy: "owner",
      now: new Date().toISOString(),
    });
    expect(revokedResult.kind).toBe("ok");
    const forged = `msm_${"A".repeat(43)}`;
    const cases: Array<{ label: string; headers: Record<string, string> }> = [
      { label: "missing", headers: {} },
      { label: "non-bearer", headers: { authorization: "Basic dXNlcjpwYXNz" } },
      { label: "forged", headers: { authorization: `Bearer ${forged}` } },
      { label: "revoked", headers: { authorization: `Bearer ${revoked.secret}` } },
    ];
    for (const entry of cases) {
      const res = await postMcp(db, null, { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: entry.headers });
      expect(res.status, entry.label).toBe(401);
      expect(res.headers.get("www-authenticate"), entry.label).toBe(EXPECTED_WWW_AUTHENTICATE);
      expect(res.headers.get("location"), entry.label).toBeNull();
      expect(res.headers.get("content-type") ?? "", entry.label).toContain("application/json");
      expect(await res.json(), entry.label).toEqual({ error: "unauthorized" });
    }

    const otherOrigin = await worker.fetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      envFor(db),
    );
    expect(otherOrigin.status).toBe(401);
    expect(otherOrigin.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  test("a token whose workspace was deleted answers 401 JSON with WWW-Authenticate", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    expect(await deleteWorkspace(db, WORKSPACE_A, new Date().toISOString(), "self-hosted")).toBe("deleted");
    const revoked = db.raw
      .query("SELECT revoked_at, revoked_by FROM workspace_mcp_tokens WHERE id = ?")
      .get(token.id) as { revoked_at: string | null; revoked_by: string | null };
    expect(revoked.revoked_at).not.toBeNull();
    expect(revoked.revoked_by).toBe("system:workspace-retired");
    const res = await postMcp(db, token.secret, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(EXPECTED_WWW_AUTHENTICATE);
    expect(res.headers.get("content-type") ?? "").toContain("application/json");
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("a missing server master key answers 503 mcp_unconfigured", async () => {
    const db = fixture();
    const res = await postMcp(
      db,
      "msm_any",
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { env: { DASHBOARD_ENCRYPTION_KEY: undefined } },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "mcp_unconfigured" });
  });

  test("the /mcp/ boundary path uses the same authentication", async () => {
    const db = fixture();
    const missing = await postMcp(db, null, { jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/mcp/" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe(EXPECTED_WWW_AUTHENTICATE);
    const token = await mintToken(db, WORKSPACE_A);
    const ok = await postMcp(db, token.secret, { jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/mcp/" });
    expect(ok.status).toBe(200);
  });
});

describe("/mcp method boundaries", () => {
  test("GET and DELETE on /mcp and /mcp/ answer 405 with Allow: POST", async () => {
    const db = fixture();
    for (const path of ["/mcp", "/mcp/"]) {
      for (const method of ["GET", "DELETE"]) {
        const res = await sendMethod(db, method, path);
        expect(res.status, `${method} ${path}`).toBe(405);
        expect(res.headers.get("allow"), `${method} ${path}`).toBe("POST");
        expect(res.headers.get("content-type") ?? "").toContain("application/json");
        expect(await res.json()).toEqual({ error: "method_not_allowed" });
      }
    }
  });

  test("unknown /mcp/* subpaths answer 404 JSON instead of the SPA shell or login redirect", async () => {
    const db = fixture();
    for (const [method, path] of [
      ["GET", "/mcp/unknown"],
      ["POST", "/mcp/unknown/nested"],
    ] as const) {
      const res = await sendMethod(db, method, path);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      expect(res.headers.get("location")).toBeNull();
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });
});

describe("/mcp JSON-RPC protocol", () => {
  test("initialize returns protocol 2025-03-26, tools capability, and an APP_VERSION-shaped serverInfo", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const res = await postMcp(db, token.secret, {
      jsonrpc: "2.0",
      id: "init-1",
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jsonrpc: string;
      id: string;
      result: {
        protocolVersion: string;
        capabilities: { tools?: unknown };
        serverInfo: { name: string; version: string };
      };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe("init-1");
    expect(body.result.protocolVersion).toBe("2025-03-26");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.serverInfo.name).toBe("mstar-inspector");
    expect(typeof body.result.serverInfo.version).toBe("string");
    expect(body.result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("notifications/initialized returns no JSON-RPC error body", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const res = await postMcp(db, token.secret, null, {
      rawBody: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect([202, 204]).toContain(res.status);
    expect(await res.text()).toBe("");
  });

  test("JSON-RPC notifications without an id answer 202 with an empty body", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const notifications = [
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1, reason: "cancelled" },
      },
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "p-1", progress: 1, total: 2 },
      },
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "list_repositories", arguments: {} },
      },
    ];
    for (const notification of notifications) {
      const res = await postMcp(db, token.secret, notification);
      expect(res.status, notification.method).toBe(202);
      expect(await res.text(), notification.method).toBe("");
    }
  });

  test("ping returns an empty result object", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const { res, body } = await rpc(db, token.secret, "ping");
    expect(res.status).toBe(200);
    expect(body.result).toEqual({});
  });

  test("tools/list exposes exactly the ten tools with object input schemas and annotations", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const { body } = await rpc(db, token.secret, "tools/list");
    const result = body.result as {
      tools: Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        annotations: Record<string, unknown>;
      }>;
    };
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "list_repositories",
      "list_pull_requests",
      "get_pr_review",
      "list_open_findings",
      "get_fix_prompt",
      "get_quality_insights",
      "get_review_rules",
      "record_finding_feedback",
      "list_feedback_candidates",
      "trigger_rerun",
    ]);
    const readOnlyAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
    const feedbackAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
    const rerunAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    };
    const expectedAnnotations: Record<string, Record<string, boolean>> = {
      list_repositories: readOnlyAnnotations,
      list_pull_requests: readOnlyAnnotations,
      get_pr_review: readOnlyAnnotations,
      list_open_findings: readOnlyAnnotations,
      get_fix_prompt: readOnlyAnnotations,
      get_quality_insights: readOnlyAnnotations,
      get_review_rules: readOnlyAnnotations,
      record_finding_feedback: feedbackAnnotations,
      list_feedback_candidates: readOnlyAnnotations,
      trigger_rerun: rerunAnnotations,
    };
    for (const tool of result.tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.inputSchema.properties).toBe("object");
      expect(Object.keys(tool.annotations).sort(), tool.name).toEqual([
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
        "readOnlyHint",
      ]);
      expect(tool.annotations, tool.name).toEqual(expectedAnnotations[tool.name]!);
    }
  });

  test("malformed JSON returns -32700 without a 500", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const res = await postMcp(db, token.secret, null, { rawBody: "{" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as RpcBody;
    expect(body.error?.code).toBe(-32700);
    expect(body.id).toBeNull();
  });

  test("invalid request shapes return -32600 without a 500", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    for (const rawBody of [
      JSON.stringify({ id: 1, method: "ping" }),
      JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }),
      JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
      JSON.stringify("not-an-object"),
    ]) {
      const res = await postMcp(db, token.secret, null, { rawBody });
      expect(res.status).toBe(200);
      const body = (await res.json()) as RpcBody;
      expect(body.error?.code, rawBody).toBe(-32600);
    }
  });

  test("unknown methods return -32601", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const { res, body } = await rpc(db, token.secret, "does/not/exist");
    expect(res.status).toBe(200);
    expect(body.error?.code).toBe(-32601);
  });

  test("unknown tools return -32602 and invalid tool arguments return isError without a 500", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A);
    const unknown = await rpc(db, token.secret, "tools/call", { name: "drop_everything", arguments: {} });
    expect(unknown.body.error?.code).toBe(-32602);

    const invalidCalls: Array<{ name: string; args: unknown }> = [
      { name: "list_repositories", args: { limit: 0 } },
      { name: "list_pull_requests", args: { owner: 123 } },
      { name: "get_pr_review", args: { owner: "acme", repo: "widgets" } },
      { name: "list_open_findings", args: { mergeClass: "blocker" } },
      { name: "get_fix_prompt", args: { owner: "acme", repo: "widgets", prNumber: 1, maxChars: 0 } },
      { name: "get_quality_insights", args: { repo: "not-a-repo" } },
    ];
    for (const entry of invalidCalls) {
      const { res, body } = await rpc(db, token.secret, "tools/call", { name: entry.name, arguments: entry.args });
      expect(res.status, entry.name).toBe(200);
      const result = body.result as ToolCallBody;
      expect(result.isError, entry.name).toBe(true);
      expect(result.content[0]?.type, entry.name).toBe("text");
    }
    const nonObject = await rpc(db, token.secret, "tools/call", { name: "list_repositories", arguments: "nope" });
    expect((nonObject.body.result as ToolCallBody).isError).toBe(true);
  });
});

describe("/mcp tools", () => {
  test("list_repositories projects repo_owner/repo_name and isolates workspaces", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);
    const fromA = await callTool<{
      repositories: Array<{
        id: string;
        name: string;
        owner: string | null;
        repo: string | null;
        reviewEnabled: boolean;
        reviewLevel: string | null;
        createdAt: string;
      }>;
    }>(db, tokenA.secret, "list_repositories");
    expect(fromA.result.isError).toBeUndefined();
    expect(fromA.result.content[0]?.type).toBe("text");
    expect(fromA.payload.repositories.map((repo) => repo.repo).sort()).toEqual(["portal", "widgets"]);
    const widgets = fromA.payload.repositories.find((repo) => repo.repo === "widgets");
    expect(widgets).toMatchObject({
      id: TARGET_A_WIDGETS,
      name: "widgets",
      owner: "acme",
      repo: "widgets",
      reviewEnabled: true,
      reviewLevel: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(Object.keys(widgets ?? {})).not.toContain("repo_owner");
    expect(Object.keys(widgets ?? {})).not.toContain("repo_name");
    expect(fromA.payload.repositories.some((repo) => repo.repo === "deleted")).toBe(false);

    const fromB = await callTool<{ repositories: Array<{ owner: string | null; repo: string | null }> }>(
      db,
      tokenB.secret,
      "list_repositories",
    );
    expect(fromB.payload.repositories.map((repo) => `${repo.owner}/${repo.repo}`)).toEqual(["other/lib"]);
  });

  test("list_pull_requests applies owner-only, repo-only filters and SQL LIMIT over live workspace targets", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);
    type PullRequestPayload = {
      pull_requests: Array<{
        owner: string;
        repo: string;
        prNumber: number;
        title: string | null;
        state: string;
        headSha: string | null;
        lastSeenAt: string;
        latestVerdict: string | null;
        latestReviewedAt: string | null;
      }>;
    };

    const all = await callTool<PullRequestPayload>(db, tokenA.secret, "list_pull_requests");
    expect(all.payload.pull_requests.map((pr) => `${pr.repo}#${pr.prNumber}`)).toEqual([
      "widgets#2",
      "widgets#1",
      "portal#5",
    ]);
    const widgetsOne = all.payload.pull_requests.find((pr) => pr.prNumber === 1);
    expect(widgetsOne).toMatchObject({
      owner: "acme",
      repo: "widgets",
      title: "Widgets one",
      state: "open",
      headSha: "sha-w1",
      latestVerdict: "ship it",
      latestReviewedAt: new Date(NOW_MS - HOUR_MS).toISOString(),
    });

    const ownerOnly = await callTool<PullRequestPayload>(db, tokenA.secret, "list_pull_requests", { owner: "acme" });
    expect(ownerOnly.payload.pull_requests.map((pr) => pr.prNumber)).toEqual([2, 1, 5]);

    const repoOnly = await callTool<PullRequestPayload>(db, tokenA.secret, "list_pull_requests", { repo: "portal" });
    expect(repoOnly.payload.pull_requests.map((pr) => `${pr.repo}#${pr.prNumber}`)).toEqual(["portal#5"]);

    const limited = await callTool<PullRequestPayload>(db, tokenA.secret, "list_pull_requests", {
      repo: "widgets",
      limit: 1,
    });
    expect(limited.payload.pull_requests.map((pr) => pr.prNumber)).toEqual([2]);

    const ownerLimited = await callTool<PullRequestPayload>(db, tokenA.secret, "list_pull_requests", {
      owner: "acme",
      limit: 2,
    });
    expect(ownerLimited.payload.pull_requests.map((pr) => pr.prNumber)).toEqual([2, 1]);

    const deletedRepo = await callTool<PullRequestPayload>(db, tokenA.secret, "list_pull_requests", { repo: "deleted" });
    expect(deletedRepo.payload.pull_requests).toEqual([]);

    const fromB = await callTool<PullRequestPayload>(db, tokenB.secret, "list_pull_requests");
    expect(fromB.payload.pull_requests.map((pr) => `${pr.owner}/${pr.repo}#${pr.prNumber}`)).toEqual(["other/lib#9"]);
  });

  test("get_pr_review returns latest review, history, and open findings within the workspace only", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);
    type ReviewPayload = {
      found: boolean;
      owner?: string;
      repo?: string;
      prNumber?: number;
      title?: string | null;
      headSha?: string | null;
      latestReview?: { id: string; verdict: string; summaryMd: string | null; round: number; headSha: string } | null;
      reviews?: Array<{ id: string; round: number }>;
      findings?: Array<{ findingId: string; mergeClass: string | null; filePath: string | null; lineStart: number | null }>;
      round?: number | null;
    };
    const detail = await callTool<ReviewPayload>(db, tokenA.secret, "get_pr_review", {
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
    });
    expect(detail.payload).toMatchObject({
      found: true,
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
      title: "Widgets one",
      headSha: "sha-w1",
      round: 2,
      latestReview: {
        id: "review-w1-r2",
        verdict: "ship it",
        summaryMd: "second summary",
        round: 2,
        headSha: "sha-w1-r2",
      },
    });
    expect(detail.payload.reviews?.map((review) => review.id)).toEqual(["review-w1-r2", "review-w1-r1"]);
    expect(detail.payload.findings?.map((finding) => finding.findingId)).toEqual(["F-A3", "F-A1"]);
    expect(detail.payload.findings?.[0]).toMatchObject({
      mergeClass: "nit",
      filePath: "src/style.ts",
      lineStart: 3,
    });
    expect(detail.text).not.toContain("original_json");

    const crossFromA = await callTool<ReviewPayload>(db, tokenA.secret, "get_pr_review", {
      owner: "other",
      repo: "lib",
      prNumber: 9,
    });
    expect(crossFromA.payload).toEqual({ found: false });

    const crossFromB = await callTool<ReviewPayload>(db, tokenB.secret, "get_pr_review", {
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
    });
    expect(crossFromB.payload).toEqual({ found: false });

    const deleted = await callTool<ReviewPayload>(db, tokenA.secret, "get_pr_review", {
      owner: "acme",
      repo: "deleted",
      prNumber: 7,
    });
    expect(deleted.payload).toEqual({ found: false });
  });

  test("list_open_findings filters open rows by workspace, repo, PR, and merge class", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);
    type FindingsPayload = {
      findings: Array<{
        id: string;
        owner: string;
        repo: string;
        prNumber: number;
        findingId: string;
        mergeClass: string | null;
        severity: string | null;
        title: string | null;
        filePath: string | null;
        lineStart: number | null;
        body: string | null;
        state: string;
        firstSeenRound: number;
        lastSeenRound: number;
        createdAt: string;
      }>;
    };

    const all = await callTool<FindingsPayload>(db, tokenA.secret, "list_open_findings");
    expect(all.payload.findings.map((finding) => finding.findingId)).toEqual(["F-A4", "F-A3", "F-A1"]);
    expect(all.payload.findings[0]).toMatchObject({
      id: "rf-a4",
      owner: "acme",
      repo: "portal",
      prNumber: 5,
      findingId: "F-A4",
      mergeClass: "should-fix",
      severity: "should-fix",
      title: "Portal finding",
      filePath: "src/portal.ts",
      lineStart: 10,
      body: "Handle portal edge",
      state: "open",
      firstSeenRound: 1,
      lastSeenRound: 2,
    });

    const mustFix = await callTool<FindingsPayload>(db, tokenA.secret, "list_open_findings", {
      mergeClass: "must-fix",
    });
    expect(mustFix.payload.findings.map((finding) => finding.findingId)).toEqual(["F-A1"]);

    const portalOnly = await callTool<FindingsPayload>(db, tokenA.secret, "list_open_findings", { repo: "portal" });
    expect(portalOnly.payload.findings.map((finding) => finding.findingId)).toEqual(["F-A4"]);

    const ownerOnly = await callTool<FindingsPayload>(db, tokenA.secret, "list_open_findings", { owner: "acme" });
    expect(ownerOnly.payload.findings.map((finding) => finding.findingId)).toEqual(["F-A4", "F-A3", "F-A1"]);

    const prOnly = await callTool<FindingsPayload>(db, tokenA.secret, "list_open_findings", { prNumber: 1 });
    expect(prOnly.payload.findings.map((finding) => finding.findingId)).toEqual(["F-A3", "F-A1"]);

    const limited = await callTool<FindingsPayload>(db, tokenA.secret, "list_open_findings", { limit: 1 });
    expect(limited.payload.findings.map((finding) => finding.findingId)).toEqual(["F-A4"]);

    const fromB = await callTool<FindingsPayload>(db, tokenB.secret, "list_open_findings");
    expect(fromB.payload.findings.map((finding) => finding.findingId)).toEqual(["F-B1"]);
  });

  test("get_fix_prompt maps camelCase original_json to ReviewFinding and builds prompts from open findings", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    type FixPromptPayload = {
      prompt: string | null;
      pr: { owner: string; repo: string; prNumber: number; headSha: string } | null;
    };

    const built = await callTool<FixPromptPayload>(db, tokenA.secret, "get_fix_prompt", {
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
    });
    expect(built.payload.pr).toEqual({ owner: "acme", repo: "widgets", prNumber: 1, headSha: "sha-w1" });
    expect(typeof built.payload.prompt).toBe("string");
    const prompt = built.payload.prompt ?? "";
    expect(prompt).toContain("src/app.ts:42");
    expect(prompt).toContain("Fix crash");
    expect(prompt).toContain("acme/widgets#1");
    expect(prompt).not.toContain("Style nit");
    expect(prompt).not.toContain("Rename variable");

    const withNit = await callTool<FixPromptPayload>(db, tokenA.secret, "get_fix_prompt", {
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
      includeNit: true,
    });
    expect(withNit.payload.prompt ?? "").toContain("Style nit");
    expect(withNit.payload.prompt ?? "").toContain("src/style.ts:3");

    const noFindings = await callTool<FixPromptPayload>(db, tokenA.secret, "get_fix_prompt", {
      owner: "acme",
      repo: "widgets",
      prNumber: 2,
    });
    expect(noFindings.payload.prompt).toBeNull();
    expect(noFindings.payload.pr).toEqual({ owner: "acme", repo: "widgets", prNumber: 2, headSha: "sha-w2" });

    const crossWorkspace = await callTool<FixPromptPayload>(db, tokenA.secret, "get_fix_prompt", {
      owner: "other",
      repo: "lib",
      prNumber: 9,
    });
    expect(crossWorkspace.payload).toEqual({ prompt: null, pr: null });
  });

  test("get_quality_insights reuses workspace insights and includes quality_metrics", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);
    type InsightsPayload = {
      window_days: number;
      repo?: string;
      reviews_total: number;
      findings_by_severity: Array<{ severity: string; count: number }>;
      verdict_distribution: Array<{ verdict: string; count: number }>;
      weekly_trend: Array<{ week_start: string; reviews: number; findings: number }>;
      daily_trend: Array<{ day_start: string; reviews: number; findings: number }>;
      findings_distribution: Array<{ bucket_start: string; granularity: string; by_severity: Record<string, number> }>;
      repos: string[];
      quality_metrics: {
        total_findings: number;
        open_count: number;
        addressed_count: number;
        dismissed_count: number;
        by_merge_class: Record<string, { total: number; open: number; addressed: number; dismissed: number }>;
      };
    };

    const fromA = await callTool<InsightsPayload>(db, tokenA.secret, "get_quality_insights");
    expect(fromA.payload.window_days).toBe(30);
    expect(fromA.payload.reviews_total).toBe(2);
    expect(fromA.payload.repos).toEqual(["acme/widgets"]);
    expect(fromA.payload.quality_metrics).toMatchObject({
      total_findings: 4,
      open_count: 3,
      addressed_count: 1,
      dismissed_count: 0,
    });
    expect(fromA.payload.quality_metrics.by_merge_class["must-fix"]).toMatchObject({ total: 1, open: 1 });
    expect(fromA.payload.quality_metrics.by_merge_class["should-fix"]).toMatchObject({ total: 2, open: 1, addressed: 1 });
    expect(Array.isArray(fromA.payload.findings_by_severity)).toBe(true);
    expect(Array.isArray(fromA.payload.weekly_trend)).toBe(true);
    expect(Array.isArray(fromA.payload.daily_trend)).toBe(true);

    const filtered = await callTool<InsightsPayload>(db, tokenA.secret, "get_quality_insights", {
      windowDays: 7,
      repo: "acme/portal",
    });
    expect(filtered.payload.window_days).toBe(7);
    expect(filtered.payload.repo).toBe("acme/portal");
    expect(filtered.payload.quality_metrics.total_findings).toBe(1);
    expect(filtered.payload.quality_metrics.open_count).toBe(1);

    const fromB = await callTool<InsightsPayload>(db, tokenB.secret, "get_quality_insights");
    expect(fromB.payload.reviews_total).toBe(1);
    expect(fromB.payload.repos).toEqual(["other/lib"]);
    expect(fromB.payload.quality_metrics.total_findings).toBe(1);
    expect(fromB.payload.quality_metrics.open_count).toBe(1);
  });

  test("tool arguments cannot override the token workspace scope", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);

    const repos = await callTool<{
      repositories: Array<{ owner: string | null; repo: string | null }>;
    }>(db, tokenA.secret, "list_repositories", {
      workspace_id: WORKSPACE_B,
      workspaceId: WORKSPACE_B,
    });
    expect(repos.result.isError).toBeUndefined();
    const names = repos.payload.repositories.map((repo) => `${repo.owner}/${repo.repo}`);
    expect(names).not.toContain("other/lib");
    expect(names.sort()).toEqual(["acme/portal", "acme/widgets"]);

    const findings = await callTool<{
      findings: Array<{ owner: string; repo: string; findingId: string }>;
    }>(db, tokenA.secret, "list_open_findings", { workspace_id: WORKSPACE_B });
    expect(findings.result.isError).toBeUndefined();
    expect(
      findings.payload.findings.some(
        (finding) => finding.owner === "other" || finding.repo === "lib" || finding.findingId === "F-B1",
      ),
    ).toBe(false);
  });

  test("no tool response contains internal RP keys", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);
    const calls: Array<{ token: string; name: string; args: unknown }> = [
      { token: tokenA.secret, name: "list_repositories", args: {} },
      { token: tokenA.secret, name: "list_pull_requests", args: {} },
      { token: tokenA.secret, name: "get_pr_review", args: { owner: "acme", repo: "widgets", prNumber: 1 } },
      { token: tokenA.secret, name: "list_open_findings", args: {} },
      { token: tokenA.secret, name: "get_fix_prompt", args: { owner: "acme", repo: "widgets", prNumber: 1 } },
      { token: tokenA.secret, name: "get_quality_insights", args: {} },
      { token: tokenB.secret, name: "get_quality_insights", args: {} },
    ];
    const forbiddenKey = /(^rp|_rp(?:_|$)|rppercredit|percredit)/i;
    const forbiddenText = /rpPerCredit|cost_rp|rp_per_credit|"rp_/;
    for (const entry of calls) {
      const { text } = await callTool<unknown>(db, entry.token, entry.name, entry.args);
      expect(text, entry.name).not.toMatch(forbiddenText);
      const keys = collectKeys(JSON.parse(text));
      for (const key of keys) expect(key, `${entry.name} key ${key}`).not.toMatch(forbiddenKey);
    }
  });
});

function seedSubscription(db: TestD1, workspaceId: string, planId: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES (?, ?, 'active', '2026-10-24T00:00:00.000Z', '2026-10-24T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
    )
    .run(workspaceId, planId);
}

describe("/mcp SaaS plan gating", () => {
  const SAAS: Partial<Env> = { DEPLOYMENT_MODE: "saas" };

  function lastUsedAtOf(db: TestD1, tokenId: string): string | null {
    const row = db.raw
      .query("SELECT last_used_at FROM workspace_mcp_tokens WHERE id = ?")
      .get(tokenId);
    if (row === null || typeof row !== "object" || !("last_used_at" in row)) return null;
    return typeof row.last_used_at === "string" ? row.last_used_at : null;
  }

  function rowCount(db: TestD1, table: "finding_feedback" | "pull_requests"): number {
    const row = db.raw.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
    return row.count;
  }

  async function expectRequiresPro(res: Response, label: string): Promise<void> {
    expect(res.status, label).toBe(403);
    expect(res.headers.get("www-authenticate"), label).toBeNull();
    expect(res.headers.get("content-type") ?? "", label).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body, label).toEqual({ error: "mcp_requires_pro" });
    expect(body, label).not.toHaveProperty("result");
    expect(body, label).not.toHaveProperty("jsonrpc");
  }

  test("saas free workspace is refused before JSON-RPC parsing or tool execution", async () => {
    const db = fixture();
    seedSubscription(db, WORKSPACE_B, "free");
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    for (const [label, secret] of [
      ["no subscription", tokenA.secret],
      ["free subscription", tokenB.secret],
    ] as const) {
      const ping = await postMcp(
        db,
        secret,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { env: SAAS },
      );
      await expectRequiresPro(ping, `${label} ping`);

      const list = await postMcp(
        db,
        secret,
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { env: SAAS },
      );
      await expectRequiresPro(list, `${label} tools/list`);

      const call = await postMcp(
        db,
        secret,
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_repositories", arguments: {} } },
        { env: SAAS },
      );
      await expectRequiresPro(call, `${label} tools/call`);
    }
    expect(lastUsedAtOf(db, tokenA.id)).toBeNull();
    expect(lastUsedAtOf(db, tokenB.id)).toBeNull();
  });

  test("saas pro and unlimited workspaces keep normal JSON-RPC responses", async () => {
    const db = fixture();
    seedSubscription(db, WORKSPACE_A, "pro");
    seedSubscription(db, WORKSPACE_B, "unlimited");
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    for (const [label, secret] of [
      ["pro", tokenA.secret],
      ["unlimited", tokenB.secret],
    ] as const) {
      const res = await postMcp(
        db,
        secret,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { env: SAAS },
      );
      expect(res.status, label).toBe(200);
      const body = (await res.json()) as RpcBody;
      expect(body.jsonrpc, label).toBe("2.0");
      expect(body.result, label).toEqual({});
    }
    expect(typeof lastUsedAtOf(db, tokenA.id)).toBe("string");
    expect(typeof lastUsedAtOf(db, tokenB.id)).toBe("string");
  });

  test("downgrading pro to free rejects the same existing token on the next request", async () => {
    const db = fixture();
    seedSubscription(db, WORKSPACE_A, "pro");
    const token = await mintToken(db, WORKSPACE_A);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

    const before = await postMcp(db, token.secret, ping, { env: SAAS });
    expect(before.status).toBe(200);
    expect(typeof lastUsedAtOf(db, token.id)).toBe("string");

    const staleAt = "2026-12-22T10:00:00.000Z";
    db.raw
      .prepare("UPDATE workspace_mcp_tokens SET last_used_at = ? WHERE id = ?")
      .run(staleAt, token.id);
    db.raw
      .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = ?")
      .run(WORKSPACE_A);

    const after = await postMcp(db, token.secret, ping, { env: SAAS });
    await expectRequiresPro(after, "after downgrade");
    expect(lastUsedAtOf(db, token.id)).toBe(staleAt);
  });

  test("self-hosted workspace with a free subscription is exempt", async () => {
    const db = fixture();
    seedSubscription(db, WORKSPACE_A, "free");
    const token = await mintToken(db, WORKSPACE_A, "write-token", ["mcp:read", "mcp:write"]);

    const res = await postMcp(db, token.secret, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as RpcBody;
    expect(body.result).toEqual({});

    const rules = await postMcp(db, token.secret, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_review_rules", arguments: {} },
    });
    expect(rules.status).toBe(200);
    const rulesBody = (await rules.json()) as RpcBody;
    expect(rulesBody.error).toBeUndefined();
    expect((rulesBody.result as ToolCallBody).isError).toBeUndefined();

    const rerun = await postMcp(db, token.secret, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "trigger_rerun", arguments: { owner: "acme", repo: "widgets", prNumber: 1 } },
    });
    expect(rerun.status).toBe(200);
    const rerunBody = (await rerun.json()) as RpcBody;
    expect(rerunBody.error).toBeUndefined();
    const rerunResult = rerunBody.result as ToolCallBody;
    expect(rerunResult.isError).toBeUndefined();
    expect(JSON.parse(rerunResult.content[0]?.text ?? "{}")).toEqual({
      ok: false,
      reason: "no_installation",
      headSha: "sha-w1",
      targetId: TARGET_A_WIDGETS,
    });
  });

  test("saas free workspace refuses new write tools with zero D1 mutations and zero enqueues", async () => {
    const db = fixture();
    seedSubscription(db, WORKSPACE_B, "free");
    const token = await mintToken(db, WORKSPACE_B);
    const staleAt = "2026-12-22T10:00:00.000Z";
    db.raw
      .prepare("UPDATE workspace_mcp_tokens SET last_used_at = ? WHERE id = ?")
      .run(staleAt, token.id);
    const feedbackBefore = rowCount(db, "finding_feedback");
    const pullRequestsBefore = rowCount(db, "pull_requests");
    const sends: unknown[] = [];
    const spyQueue = {
      send: async (message: unknown) => {
        sends.push(message);
      },
    } as unknown as Env["REVIEW_QUEUE"];
    const env = { DEPLOYMENT_MODE: "saas", REVIEW_QUEUE: spyQueue };

    const feedback = await postMcp(
      db,
      token.secret,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "record_finding_feedback",
          arguments: { reviewFindingId: "rf-b1", signal: "false_positive" },
        },
      },
      { env },
    );
    await expectRequiresPro(feedback, "free record_finding_feedback");

    const rerun = await postMcp(
      db,
      token.secret,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "trigger_rerun",
          arguments: { owner: "other", repo: "lib", prNumber: 9 },
        },
      },
      { env },
    );
    await expectRequiresPro(rerun, "free trigger_rerun");

    expect(rowCount(db, "finding_feedback")).toBe(feedbackBefore);
    expect(rowCount(db, "pull_requests")).toBe(pullRequestsBefore);
    expect(lastUsedAtOf(db, token.id)).toBe(staleAt);
    expect(sends).toHaveLength(0);
  });
});

describe("/mcp token scopes (mcp:read / mcp:write)", () => {
  async function scopeDenied(db: TestD1, secret: string, name: string, args: unknown): Promise<string> {
    const { res, body } = await rpc(db, secret, "tools/call", { name, arguments: args });
    expect(res.status, name).toBe(200);
    const result = body.result as ToolCallBody | undefined;
    if (result === undefined) throw new Error(`${name}: missing result (${JSON.stringify(body)})`);
    expect(result.isError, name).toBe(true);
    return result.content[0]?.text ?? "";
  }

  test("mcp:read and legacy ['read'] tokens read successfully and fail closed on write tools", async () => {
    for (const kind of ["mcp:read", "legacy-read"] as const) {
      const db = fixture();
      const token =
        kind === "mcp:read"
          ? await mintToken(db, WORKSPACE_A, "read-token", ["mcp:read"])
          : await mintToken(db, WORKSPACE_A, "legacy-token");
      if (kind === "legacy-read") {
        db.raw
          .prepare("UPDATE workspace_mcp_tokens SET scopes_json = ? WHERE id = ?")
          .run('["read"]', token.id);
      }

      const listed = await callTool<{ repositories: Array<{ repo: string | null }> }>(
        db,
        token.secret,
        "list_repositories",
      );
      expect(listed.result.isError, kind).toBeUndefined();
      expect(listed.payload.repositories.map((repo) => repo.repo).sort(), kind).toEqual([
        "portal",
        "widgets",
      ]);

      const feedbackBefore = countOf(db, "finding_feedback");
      const feedbackText = await scopeDenied(db, token.secret, "record_finding_feedback", {
        reviewFindingId: "rf-a1",
        signal: "false_positive",
      });
      expect(feedbackText, kind).toMatch(/mcp:write|scope|write|forbidden|permission/i);
      expect(countOf(db, "finding_feedback"), kind).toBe(feedbackBefore);

      const rerunText = await scopeDenied(db, token.secret, "trigger_rerun", {
        owner: "acme",
        repo: "widgets",
        prNumber: 1,
      });
      expect(rerunText, kind).toMatch(/mcp:write|scope|write|forbidden|permission/i);
      expect(countOf(db, "review_rerun_claims"), kind).toBe(0);
    }
  });

  test("a token with mcp:write succeeds on record_finding_feedback and trigger_rerun", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A, "write-token", ["mcp:read", "mcp:write"]);

    const feedbackBefore = countOf(db, "finding_feedback");
    const feedback = await callTool<Record<string, unknown>>(db, token.secret, "record_finding_feedback", {
      reviewFindingId: "rf-a1",
      signal: "false_positive",
    });
    expect(feedback.result.isError).toBeUndefined();
    expect(countOf(db, "finding_feedback")).toBe(feedbackBefore + 1);

    const rerun = await callTool<{ ok: boolean; reason?: string; status?: string }>(
      db,
      token.secret,
      "trigger_rerun",
      { owner: "acme", repo: "widgets", prNumber: 1 },
    );
    expect(rerun.result.isError).toBeUndefined();
    expect(rerun.payload.ok).toBe(false);
    expect(rerun.payload.reason).toBe("no_installation");
  });
});

describe("/mcp maintenance and rerun gates (M3)", () => {
  test("an active maintenance window refuses /mcp with 503 before token or tool work", async () => {
    const db = fixture();
    const token = await mintToken(db, WORKSPACE_A, "maintenance-token", ["mcp:read", "mcp:write"]);
    const staleAt = "2026-12-22T10:00:00.000Z";
    db.raw.prepare("UPDATE workspace_mcp_tokens SET last_used_at = ? WHERE id = ?").run(staleAt, token.id);
    await setMaintenanceMode(
      db,
      { enabled: true, reason: "backfill", actor: "operator" },
      new Date().toISOString(),
    );

    const feedbackBefore = countOf(db, "finding_feedback");
    for (const [label, secret] of [
      ["authenticated", token.secret],
      ["anonymous", null],
    ] as const) {
      const res = await postMcp(db, secret, { jsonrpc: "2.0", id: 1, method: "ping" });
      expect(res.status, label).toBe(503);
      const raw = await res.text();
      expect(raw, label).toMatch(/maintenance/i);
      const body: unknown = JSON.parse(raw);
      if (body === null || typeof body !== "object") throw new Error(`${label}: body is not an object`);
      expect(body, label).not.toHaveProperty("result");
      expect(body, label).not.toHaveProperty("jsonrpc");
    }

    const writeCall = await postMcp(db, token.secret, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "record_finding_feedback",
        arguments: { reviewFindingId: "rf-a1", signal: "false_positive" },
      },
    });
    expect(writeCall.status).toBe(503);
    expect(await writeCall.text()).toMatch(/maintenance/i);
    expect(countOf(db, "finding_feedback")).toBe(feedbackBefore);
    expect(tokenLastUsedAt(db, token.id)).toBe(staleAt);
  });

  test("trigger_rerun refuses when the review.route.workflow gate is closed", async () => {
    const db = fixture();
    seedRerunInstallation(db, "bot-a", WORKSPACE_A, 9101);
    const token = await mintToken(db, WORKSPACE_A, "write-token", ["mcp:read", "mcp:write"]);
    db.raw
      .prepare("UPDATE review_runtime_settings SET value = 'off' WHERE key = 'review.route.workflow'")
      .run();

    const sends: unknown[] = [];
    const res = await postMcp(
      db,
      token.secret,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "trigger_rerun",
          arguments: { owner: "acme", repo: "widgets", prNumber: 1 },
        },
      },
      {
        env: {
          REVIEW_QUEUE: {
            send: async (message: unknown) => {
              sends.push(message);
            },
          } as unknown as Env["REVIEW_QUEUE"],
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as RpcBody;
    expect(body.error).toBeUndefined();
    const result = body.result as ToolCallBody;
    expect(result.isError).toBeUndefined();
    const text = result.content[0]?.text ?? "null";
    const payload: unknown = JSON.parse(text);
    if (
      payload === null ||
      typeof payload !== "object" ||
      !("ok" in payload) ||
      payload.ok !== false ||
      !("reason" in payload) ||
      typeof payload.reason !== "string"
    ) {
      throw new Error(`unexpected trigger_rerun payload: ${text}`);
    }
    expect(payload.reason).toMatch(/gate|workflow|route/i);
    expect(sends).toHaveLength(0);
    expect(countOf(db, "review_rerun_claims")).toBe(0);
  });
});
