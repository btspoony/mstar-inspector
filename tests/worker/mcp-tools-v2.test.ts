import { describe, expect, test } from "bun:test";
import type { ExecutionContext } from "@cloudflare/workers-types";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import { NO_REVIEW_BOT_SKIP_REASON } from "../../src/contracts/failure-stages";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import { mcpApp } from "../../src/mcp/index";
import type { TriggerRerunOutcome } from "../../src/mcp/rerun";
import { MCP_TOOLS } from "../../src/mcp/tools";
import { mintWorkspaceMcpToken } from "../../src/store/workspace-mcp-tokens";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedBot, seedTarget, syncSplitPair, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const MASTER_KEY = btoa("0123456789abcdef0123456789abcdef");
const WORKSPACE_A = "ws-a";
const WORKSPACE_B = "ws-b";
const TARGET_A_WIDGETS = "target-a-widgets";
const TARGET_A_PORTAL = "target-a-portal";
const TARGET_A_DELETED = "target-a-deleted";
const TARGET_A_DUP_1 = "target-a-dup-1";
const TARGET_A_DUP_2 = "target-a-dup-2";
const TARGET_B_LIB = "target-b-lib";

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

type WorkspaceRules = {
  customRules: string;
  pathIgnoreGlobs: string[];
  targetBranches: string[];
  outputLanguage: string;
};

type FeedbackRow = {
  id: string;
  workspaceId: string;
  targetId: string;
  reviewFindingId: string;
  owner: string;
  repo: string;
  prNumber: number;
  findingId: string;
  signal: string;
  note: string | null;
  category: string | null;
  filePath: string | null;
  mergeClass: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
};

type CandidatePayload = {
  pathIgnore: Array<{
    kind: string;
    key: string;
    filePath: string;
    count: number;
    feedbackIds: string[];
    signals: string[];
  }>;
  customRule: Array<{
    kind: string;
    key: string;
    category: string;
    mergeClass: string | null;
    count: number;
    feedbackIds: string[];
    sampleNotes: string[];
    draftRuleText: string;
  }>;
};

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: "test-mcp-tools-v2-session-32-bytes!",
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

function seedWorkspaceRules(
  db: TestD1,
  row: {
    workspaceId: string;
    customRules: string;
    pathIgnoreGlobs: string[];
    targetBranches: string[];
    outputLanguage: string;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_review_rules
         (workspace_id, custom_rules, path_ignore_globs_json, target_branches_json,
          output_language, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, 'fixture', '2026-12-20T00:00:00.000Z')`,
    )
    .run(
      row.workspaceId,
      row.customRules,
      JSON.stringify(row.pathIgnoreGlobs),
      JSON.stringify(row.targetBranches),
      row.outputLanguage,
    );
}

function seedTargetRules(
  db: TestD1,
  row: {
    targetId: string;
    workspaceId: string;
    customRules: string | null;
    outputLanguage: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO target_review_rules
         (target_id, workspace_id, custom_rules, path_ignore_globs_json, target_branches_json,
          output_language, updated_by, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, 'fixture', '2026-12-20T00:00:00.000Z')`,
    )
    .run(row.targetId, row.workspaceId, row.customRules, row.outputLanguage);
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
    createdMs: number;
    original: {
      title: string;
      body: string;
      filePath: string | null;
      lineStart: number | null;
      lineEnd: number | null;
      mergeClass: string;
      category: string | null;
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
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'sha', 'sha', 1, 2, 'open', ?, ?, ?)`,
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
      row.createdMs,
      row.createdMs,
      row.targetId,
    );
}

function seedFeedback(
  db: TestD1,
  row: {
    id: string;
    workspaceId: string;
    targetId: string;
    reviewFindingId: string;
    owner: string;
    repo: string;
    prNumber: number;
    findingId: string;
    signal: "helpful" | "false_positive" | "intentional" | "noisy_style";
    note: string | null;
    category: string | null;
    filePath: string | null;
    mergeClass: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO finding_feedback
         (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
          signal, note, category, file_path, merge_class,
          created_by, created_at, updated_by, updated_at,
          promoted_at, promoted_kind, promoted_value, promoted_scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fixture', '2026-12-20T00:00:00.000Z',
               'fixture', '2026-12-20T00:00:00.000Z', NULL, NULL, NULL, NULL)`,
    )
    .run(
      row.id,
      row.workspaceId,
      row.targetId,
      row.reviewFindingId,
      row.owner,
      row.repo,
      row.prNumber,
      row.findingId,
      row.signal,
      row.note,
      row.category,
      row.filePath,
      row.mergeClass,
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
  seedTarget(db, "bot-a", {
    id: TARGET_A_DUP_1,
    workspaceId: WORKSPACE_A,
    name: "dup-one",
    repoId: 9105,
    repoOwner: "acme",
    repoName: "dup",
  });
  seedTarget(db, "bot-a", {
    id: TARGET_A_DUP_2,
    workspaceId: WORKSPACE_A,
    name: "dup-two",
    repoId: 9106,
    repoOwner: "acme",
    repoName: "dup",
  });
  seedTarget(db, "bot-b", {
    id: TARGET_B_LIB,
    workspaceId: WORKSPACE_B,
    name: "lib",
    repoId: 9104,
    repoOwner: "other",
    repoName: "lib",
  });

  seedWorkspaceRules(db, {
    workspaceId: WORKSPACE_A,
    customRules: "Workspace A rules",
    pathIgnoreGlobs: ["dist/**"],
    targetBranches: ["main"],
    outputLanguage: "en",
  });
  seedTargetRules(db, {
    targetId: TARGET_A_WIDGETS,
    workspaceId: WORKSPACE_A,
    customRules: "Widgets override",
    outputLanguage: "zh-CN",
  });

  seedFinding(db, {
    id: "rf-a1",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    findingId: "F-A1",
    createdMs: 1000,
    original: {
      title: "Fix crash",
      body: "Guard null input",
      filePath: "src/app.ts",
      lineStart: 42,
      lineEnd: 44,
      mergeClass: "must-fix",
      category: "bug",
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
    createdMs: 2000,
    original: {
      title: "Style nit",
      body: "Fix spacing",
      filePath: "src/portal.ts",
      lineStart: 3,
      lineEnd: 3,
      mergeClass: "nit",
      category: "style",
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
    createdMs: 3000,
    original: {
      title: "Deleted target finding",
      body: "Must never surface",
      filePath: "src/deleted.ts",
      lineStart: 1,
      lineEnd: 1,
      mergeClass: "must-fix",
      category: "bug",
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
    createdMs: 4000,
    original: {
      title: "Lib finding",
      body: "Workspace B only finding",
      filePath: "lib/b.ts",
      lineStart: 5,
      lineEnd: 6,
      mergeClass: "must-fix",
      category: "bug",
    },
  });
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('review.route.workflow', 'on', datetime('now'))",
    )
    .run();
  return db;
}

function seedCandidateFeedback(db: TestD1): void {
  seedFeedback(db, {
    id: "fb-a1",
    workspaceId: WORKSPACE_A,
    targetId: TARGET_A_WIDGETS,
    reviewFindingId: "rf-a1",
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    findingId: "F-A1",
    signal: "false_positive",
    note: "false alarm",
    category: "bug",
    filePath: "src/app.ts",
    mergeClass: "must-fix",
  });
  seedFeedback(db, {
    id: "fb-a4",
    workspaceId: WORKSPACE_A,
    targetId: TARGET_A_PORTAL,
    reviewFindingId: "rf-a4",
    owner: "acme",
    repo: "portal",
    prNumber: 5,
    findingId: "F-A4",
    signal: "noisy_style",
    note: "noisy",
    category: "style",
    filePath: "src/portal.ts",
    mergeClass: "nit",
  });
  seedFeedback(db, {
    id: "fb-b1",
    workspaceId: WORKSPACE_B,
    targetId: TARGET_B_LIB,
    reviewFindingId: "rf-b1",
    owner: "other",
    repo: "lib",
    prNumber: 9,
    findingId: "F-B1",
    signal: "false_positive",
    note: "b note",
    category: "bug",
    filePath: "lib/b.ts",
    mergeClass: "must-fix",
  });
}

async function mintToken(db: TestD1, workspaceId: string, label = "test-token"): Promise<{ id: string; secret: string }> {
  const minted = await mintWorkspaceMcpToken(db, {
    workspaceId,
    label,
    createdBy: "owner",
    now: new Date().toISOString(),
    masterKey: MASTER_KEY,
    scopes: ["mcp:read", "mcp:write"],
  });
  if (minted.kind !== "ok") throw new Error(`mint failed: ${minted.kind}`);
  return { id: minted.token.id, secret: minted.secret };
}

async function callTool<T>(
  db: TestD1,
  token: string,
  name: string,
  args: unknown = {},
  overrides: Partial<Env> = {},
): Promise<{ res: Response; result: ToolCallBody; text: string; payload: T }> {
  const res = await worker.fetch(
    new Request("https://worker.local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    envFor(db, overrides),
  );
  const body = (await res.json()) as RpcBody;
  const result = body.result as ToolCallBody;
  const text = result.content[0]?.text ?? "";
  return { res, result, text, payload: (result.isError === true ? undefined : JSON.parse(text)) as T };
}

function feedbackCount(db: TestD1): number {
  const row = db.raw.query("SELECT COUNT(*) AS count FROM finding_feedback").get() as { count: number };
  return row.count;
}

const RERUN_HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

function seedRerunPullRequest(
  db: TestD1,
  row: {
    id: string;
    appId: string;
    targetId: string;
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO pull_requests
         (id, app_id, target_id, owner, repo, pr_number, title, state, head_sha, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Rerun PR', 'open', ?, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
    )
    .run(row.id, row.appId, row.targetId, row.owner, row.repo, row.prNumber, row.headSha);
}

function seedRerunInstallation(
  db: TestD1,
  row: {
    appId: string;
    workspaceId: string;
    installationId: number;
    accountLogin: string | null;
    removed?: boolean;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO github_app_installations
         (id, app_id, installation_id, account_login, seen_at, bound_workspace_id, removed_at)
       VALUES (?, ?, ?, ?, '2026-12-20T00:00:00.000Z', ?, ?)`,
    )
    .run(
      `inst-${row.appId}-${row.installationId}`,
      row.appId,
      row.installationId,
      row.accountLogin,
      row.workspaceId,
      row.removed === true ? "2026-12-21T00:00:00.000Z" : null,
    );
  db.raw
    .prepare(
      `INSERT INTO workspace_installations (app_id, installation_id, workspace_id, installed_at)
       VALUES (?, ?, ?, '2026-12-20T00:00:00.000Z')`,
    )
    .run(row.appId, row.installationId, row.workspaceId);
}

function rerunFixture(): TestD1 {
  const db = fixture();
  seedRerunInstallation(db, {
    appId: "bot-a",
    workspaceId: WORKSPACE_A,
    installationId: 12345,
    accountLogin: "acme",
  });
  seedRerunPullRequest(db, {
    id: "pr-rerun-1",
    appId: "bot-a",
    targetId: TARGET_A_WIDGETS,
    owner: "acme",
    repo: "widgets",
    prNumber: 1,
    headSha: RERUN_HEAD_SHA,
  });
  return db;
}

async function callRerun(
  db: TestD1,
  token: string,
  args: unknown,
  options: { sent?: ReviewJobPayload[]; env?: Partial<Env> } = {},
): Promise<{
  res: Response;
  result: ToolCallBody;
  text: string;
  payload: TriggerRerunOutcome;
  sent: ReviewJobPayload[];
}> {
  const sent = options.sent ?? [];
  const queue = {
    send: async (message: ReviewJobPayload) => {
      sent.push(message);
    },
  } as unknown as Env["REVIEW_QUEUE"];
  const coordinator = {
    idFromName: (name: string) => name,
    get: () => null,
  } as unknown as Env["PR_COORDINATOR"];
  const result = await callTool<TriggerRerunOutcome>(db, token, "trigger_rerun", args, {
    REVIEW_QUEUE: queue,
    PR_COORDINATOR: coordinator,
    ...(options.env ?? {}),
  });
  return { ...result, sent };
}

function rerunClaims(db: TestD1): Array<Record<string, unknown>> {
  return db.raw
    .query("SELECT * FROM review_rerun_claims ORDER BY created_ms")
    .all() as Array<Record<string, unknown>>;
}

describe("get_review_rules", () => {
  test("returns the authenticated workspace's default rules when called without arguments", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    const fromA = await callTool<{ scope: string; workspace: WorkspaceRules }>(db, tokenA.secret, "get_review_rules");
    expect(fromA.res.status).toBe(200);
    expect(fromA.result.isError).toBeUndefined();
    expect(fromA.payload).toEqual({
      scope: "workspace",
      workspace: {
        customRules: "Workspace A rules",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "en",
      },
    });

    const fromB = await callTool<{ scope: string; workspace: WorkspaceRules }>(db, tokenB.secret, "get_review_rules");
    expect(fromB.result.isError).toBeUndefined();
    expect(fromB.payload).toEqual({
      scope: "workspace",
      workspace: {
        customRules: "",
        pathIgnoreGlobs: [],
        targetBranches: [],
        outputLanguage: "auto",
      },
    });
  });

  test("returns a unique live target's effective rules, defaults, and overrides", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callTool<{
      scope: string;
      target: { id: string; owner: string; repo: string };
      effective: WorkspaceRules;
      defaults: WorkspaceRules;
      overrides: Record<string, boolean>;
    }>(db, tokenA.secret, "get_review_rules", { owner: "acme", repo: "widgets" });

    expect(result.result.isError).toBeUndefined();
    expect(result.payload).toEqual({
      scope: "target",
      target: { id: TARGET_A_WIDGETS, owner: "acme", repo: "widgets" },
      effective: {
        customRules: "Widgets override",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "zh-CN",
      },
      defaults: {
        customRules: "Workspace A rules",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "en",
      },
      overrides: {
        customRules: true,
        pathIgnoreGlobs: false,
        targetBranches: false,
        outputLanguage: true,
      },
    });
  });

  test("refuses missing, ambiguous, deleted, and foreign-workspace targets", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    const missing = await callTool(db, tokenA.secret, "get_review_rules", { owner: "acme", repo: "nope" });
    expect(missing.result.isError).toBe(true);
    expect(missing.text).toBe("Target not found: acme/nope");

    const ambiguous = await callTool(db, tokenA.secret, "get_review_rules", { owner: "acme", repo: "dup" });
    expect(ambiguous.result.isError).toBe(true);
    expect(ambiguous.text).toBe("Ambiguous target: acme/dup; use a unique repository");

    const deleted = await callTool(db, tokenA.secret, "get_review_rules", { owner: "acme", repo: "deleted" });
    expect(deleted.result.isError).toBe(true);
    expect(deleted.text).toBe("Target not found: acme/deleted");

    const foreignForA = await callTool(db, tokenA.secret, "get_review_rules", { owner: "other", repo: "lib" });
    expect(foreignForA.result.isError).toBe(true);
    expect(foreignForA.text).toBe("Target not found: other/lib");

    const foreignForB = await callTool(db, tokenB.secret, "get_review_rules", { owner: "acme", repo: "widgets" });
    expect(foreignForB.result.isError).toBe(true);
    expect(foreignForB.text).toBe("Target not found: acme/widgets");
  });

  test("rejects half-provided owner/repo arguments", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);

    for (const args of [{ owner: "acme" }, { repo: "widgets" }]) {
      const result = await callTool(db, tokenA.secret, "get_review_rules", args);
      expect(result.result.isError).toBe(true);
      expect(result.text).toContain("owner and repo must be provided together");
    }
  });
});

describe("record_finding_feedback", () => {
  test("writes a finding_feedback row attributed to the MCP token and ignores caller workspace/actor", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callTool<{ recorded: boolean; feedback: FeedbackRow }>(
      db,
      tokenA.secret,
      "record_finding_feedback",
      {
        reviewFindingId: "rf-a1",
        signal: "false_positive",
        note: "not a bug",
        workspaceId: WORKSPACE_B,
        actor: "spoofed",
        createdBy: "spoofed",
      },
    );

    expect(result.res.status).toBe(200);
    expect(result.result.isError).toBeUndefined();
    expect(result.payload.recorded).toBe(true);
    expect(result.payload.feedback).toMatchObject({
      workspaceId: WORKSPACE_A,
      targetId: TARGET_A_WIDGETS,
      reviewFindingId: "rf-a1",
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
      findingId: "F-A1",
      signal: "false_positive",
      note: "not a bug",
      category: "bug",
      filePath: "src/app.ts",
      mergeClass: "must-fix",
      createdBy: `mcp:${tokenA.id}`,
      updatedBy: `mcp:${tokenA.id}`,
    });

    const rows = db.raw
      .query("SELECT workspace_id, created_by, updated_by, signal, note FROM finding_feedback")
      .all() as Array<{ workspace_id: string; created_by: string; updated_by: string; signal: string; note: string | null }>;
    expect(rows).toEqual([
      {
        workspace_id: WORKSPACE_A,
        created_by: `mcp:${tokenA.id}`,
        updated_by: `mcp:${tokenA.id}`,
        signal: "false_positive",
        note: "not a bug",
      },
    ]);

    const updated = await callTool<{ recorded: boolean; feedback: FeedbackRow }>(
      db,
      tokenA.secret,
      "record_finding_feedback",
      { reviewFindingId: "rf-a1", signal: "intentional", note: "deliberate" },
    );
    expect(updated.result.isError).toBeUndefined();
    expect(updated.payload.feedback.id).toBe(result.payload.feedback.id);
    expect(updated.payload.feedback.signal).toBe("intentional");
    expect(updated.payload.feedback.note).toBe("deliberate");
    expect(updated.payload.feedback.createdBy).toBe(`mcp:${tokenA.id}`);
    expect(updated.payload.feedback.updatedBy).toBe(`mcp:${tokenA.id}`);
    expect(feedbackCount(db)).toBe(1);
  });

  test("refuses foreign-workspace, deleted-target, and unknown findings without writing", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    for (const reviewFindingId of ["rf-b1", "rf-a5", "rf-missing"]) {
      const result = await callTool(db, tokenA.secret, "record_finding_feedback", {
        reviewFindingId,
        signal: "false_positive",
      });
      expect(result.result.isError, reviewFindingId).toBe(true);
      expect(result.text, reviewFindingId).toBe("Finding not found");
    }
    const foreignFromB = await callTool(db, tokenB.secret, "record_finding_feedback", {
      reviewFindingId: "rf-a1",
      signal: "false_positive",
    });
    expect(foreignFromB.result.isError).toBe(true);
    expect(foreignFromB.text).toBe("Finding not found");
    expect(feedbackCount(db)).toBe(0);

    const ownFromB = await callTool<{ recorded: boolean; feedback: FeedbackRow }>(
      db,
      tokenB.secret,
      "record_finding_feedback",
      { reviewFindingId: "rf-b1", signal: "helpful" },
    );
    expect(ownFromB.result.isError).toBeUndefined();
    expect(ownFromB.payload.feedback.workspaceId).toBe(WORKSPACE_B);
    expect(ownFromB.payload.feedback.createdBy).toBe(`mcp:${tokenB.id}`);
    expect(ownFromB.payload.feedback.updatedBy).toBe(`mcp:${tokenB.id}`);
    expect(feedbackCount(db)).toBe(1);
  });

  test("rejects invalid signal and over-long notes without writing", async () => {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);

    const invalidSignal = await callTool(db, tokenA.secret, "record_finding_feedback", {
      reviewFindingId: "rf-a1",
      signal: "bogus",
    });
    expect(invalidSignal.result.isError).toBe(true);
    expect(invalidSignal.text).toContain("Invalid arguments:");

    const overLongNote = await callTool(db, tokenA.secret, "record_finding_feedback", {
      reviewFindingId: "rf-a1",
      signal: "false_positive",
      note: "x".repeat(501),
    });
    expect(overLongNote.result.isError).toBe(true);
    expect(overLongNote.text).toContain("Invalid arguments:");
    expect(feedbackCount(db)).toBe(0);

    const maxNote = await callTool<{ recorded: boolean; feedback: FeedbackRow }>(
      db,
      tokenA.secret,
      "record_finding_feedback",
      { reviewFindingId: "rf-a1", signal: "false_positive", note: "y".repeat(500) },
    );
    expect(maxNote.result.isError).toBeUndefined();
    expect(maxNote.payload.feedback.note).toBe("y".repeat(500));
    expect(feedbackCount(db)).toBe(1);
  });
});

describe("list_feedback_candidates", () => {
  test("returns path-ignore and custom-rule candidates scoped to the authenticated workspace", async () => {
    const db = fixture();
    seedCandidateFeedback(db);
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    const fromA = await callTool<CandidatePayload>(db, tokenA.secret, "list_feedback_candidates");
    expect(fromA.result.isError).toBeUndefined();
    expect(Object.keys(fromA.payload).sort()).toEqual(["customRule", "pathIgnore"]);
    expect(fromA.payload.pathIgnore.map((candidate) => candidate.filePath).sort()).toEqual([
      "src/app.ts",
      "src/portal.ts",
    ]);
    expect(fromA.payload.customRule.map((candidate) => candidate.key).sort()).toEqual([
      "bug|must-fix",
      "style|nit",
    ]);
    expect(fromA.payload.pathIgnore.find((candidate) => candidate.filePath === "src/app.ts")).toEqual({
      kind: "path_ignore",
      key: "src/app.ts",
      filePath: "src/app.ts",
      count: 1,
      feedbackIds: ["fb-a1"],
      signals: ["false_positive"],
    });
    expect(fromA.payload.customRule.find((candidate) => candidate.key === "bug|must-fix")).toEqual({
      kind: "custom_rule",
      key: "bug|must-fix",
      category: "bug",
      mergeClass: "must-fix",
      count: 1,
      feedbackIds: ["fb-a1"],
      sampleNotes: ["false alarm"],
      draftRuleText: 'Stop flagging "bug" findings of merge class must-fix unless they introduce a concrete defect.',
    });
    expect(fromA.text).not.toContain("lib/b.ts");
    expect(fromA.text).not.toContain("fb-b1");

    const fromB = await callTool<CandidatePayload>(db, tokenB.secret, "list_feedback_candidates");
    expect(fromB.result.isError).toBeUndefined();
    expect(fromB.payload.pathIgnore.map((candidate) => candidate.filePath)).toEqual(["lib/b.ts"]);
    expect(fromB.payload.customRule.map((candidate) => candidate.key)).toEqual(["bug|must-fix"]);
    expect(fromB.payload.pathIgnore[0]?.feedbackIds).toEqual(["fb-b1"]);
    expect(fromB.text).not.toContain("fb-a1");
    expect(fromB.text).not.toContain("fb-a4");
  });

  test("scopes candidates to a unique live target when owner and repo are given", async () => {
    const db = fixture();
    seedCandidateFeedback(db);
    const tokenA = await mintToken(db, WORKSPACE_A);

    const scoped = await callTool<CandidatePayload>(db, tokenA.secret, "list_feedback_candidates", {
      owner: "acme",
      repo: "portal",
    });
    expect(scoped.result.isError).toBeUndefined();
    expect(scoped.payload.pathIgnore.map((candidate) => candidate.filePath)).toEqual(["src/portal.ts"]);
    expect(scoped.payload.pathIgnore[0]?.feedbackIds).toEqual(["fb-a4"]);
    expect(scoped.payload.customRule.map((candidate) => candidate.key)).toEqual(["style|nit"]);

    const limited = await callTool<CandidatePayload>(db, tokenA.secret, "list_feedback_candidates", { limit: 1 });
    expect(limited.result.isError).toBeUndefined();
    expect(limited.payload.pathIgnore).toHaveLength(1);
    expect(limited.payload.customRule).toHaveLength(1);
  });

  test("rejects half-args, bad limits, and missing, ambiguous, deleted, or foreign targets", async () => {
    const db = fixture();
    seedCandidateFeedback(db);
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    for (const args of [{ owner: "acme" }, { repo: "portal" }, { limit: 0 }, { limit: 101 }]) {
      const result = await callTool(db, tokenA.secret, "list_feedback_candidates", args);
      expect(result.result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text, JSON.stringify(args)).toContain("Invalid arguments:");
    }

    const missing = await callTool(db, tokenA.secret, "list_feedback_candidates", { owner: "acme", repo: "nope" });
    expect(missing.result.isError).toBe(true);
    expect(missing.text).toBe("Target not found: acme/nope");

    const ambiguous = await callTool(db, tokenA.secret, "list_feedback_candidates", { owner: "acme", repo: "dup" });
    expect(ambiguous.result.isError).toBe(true);
    expect(ambiguous.text).toBe("Ambiguous target: acme/dup; use a unique repository");

    const deleted = await callTool(db, tokenA.secret, "list_feedback_candidates", { owner: "acme", repo: "deleted" });
    expect(deleted.result.isError).toBe(true);
    expect(deleted.text).toBe("Target not found: acme/deleted");

    const foreignForA = await callTool(db, tokenA.secret, "list_feedback_candidates", { owner: "other", repo: "lib" });
    expect(foreignForA.result.isError).toBe(true);
    expect(foreignForA.text).toBe("Target not found: other/lib");

    const foreignForB = await callTool(db, tokenB.secret, "list_feedback_candidates", {
      owner: "acme",
      repo: "widgets",
    });
    expect(foreignForB.result.isError).toBe(true);
    expect(foreignForB.text).toBe("Target not found: acme/widgets");
  });
});

describe("trigger_rerun", () => {
  test("tool description documents billing for fresh runs, already_running, and refused or recovered requests", () => {
    const tool = MCP_TOOLS.find((candidate) => candidate.name === "trigger_rerun");
    expect(tool).toBeDefined();
    const description = tool?.description ?? "";
    expect(description).toContain(
      "a fresh model execution is billed normally (same metering as a manual rerun, no billing bypass)",
    );
    expect(description).toContain("no new model charge when a run is already in progress (`already_running`)");
    expect(description).toContain(
      "when a guard refuses before enqueue, or when the request is handed off to recovery",
    );
  });

  test("soft-deleted target returns not_found with zero enqueue", async () => {
    const db = rerunFixture();
    db.raw
      .prepare("UPDATE review_targets SET deleted_at = '2026-12-21T00:00:00.000Z' WHERE id = ?")
      .run(TARGET_A_WIDGETS);
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(result.result.isError).toBeUndefined();
    expect(result.payload).toEqual({ ok: false, reason: "not_found" });
    expect(result.sent).toHaveLength(0);
    expect(rerunClaims(db)).toHaveLength(0);
  });

  test("unknown PR and foreign workspace return not_found with zero enqueue", async () => {
    const db = rerunFixture();
    seedRerunPullRequest(db, {
      id: "pr-rerun-b9",
      appId: "bot-b",
      targetId: TARGET_B_LIB,
      owner: "other",
      repo: "lib",
      prNumber: 9,
      headSha: RERUN_HEAD_SHA,
    });
    const tokenA = await mintToken(db, WORKSPACE_A);
    const tokenB = await mintToken(db, WORKSPACE_B);

    const unknown = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 99 });
    expect(unknown.result.isError).toBeUndefined();
    expect(unknown.payload).toEqual({ ok: false, reason: "not_found" });
    expect(unknown.sent).toHaveLength(0);

    const foreignPr = await callRerun(db, tokenA.secret, { owner: "other", repo: "lib", prNumber: 9 });
    expect(foreignPr.payload).toEqual({ ok: false, reason: "not_found" });
    expect(foreignPr.sent).toHaveLength(0);

    const foreignToken = await callRerun(db, tokenB.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(foreignToken.payload).toEqual({ ok: false, reason: "not_found" });
    expect(foreignToken.sent).toHaveLength(0);

    const foreignTargetId = await callRerun(db, tokenA.secret, {
      owner: "acme",
      repo: "widgets",
      prNumber: 1,
      targetId: TARGET_B_LIB,
    });
    expect(foreignTargetId.payload).toEqual({ ok: false, reason: "not_found" });
    expect(foreignTargetId.sent).toHaveLength(0);
    expect(rerunClaims(db)).toHaveLength(0);
  });

  test("ambiguous PR across two live targets refuses without targetId and proceeds with targetId", async () => {
    const db = fixture();
    seedRerunInstallation(db, {
      appId: "bot-a",
      workspaceId: WORKSPACE_A,
      installationId: 12345,
      accountLogin: "acme",
    });
    seedRerunPullRequest(db, {
      id: "pr-dup-1",
      appId: "bot-a",
      targetId: TARGET_A_DUP_1,
      owner: "acme",
      repo: "dup",
      prNumber: 3,
      headSha: "sha-dup-1",
    });
    seedRerunPullRequest(db, {
      id: "pr-dup-2",
      appId: "bot-a",
      targetId: TARGET_A_DUP_2,
      owner: "acme",
      repo: "dup",
      prNumber: 3,
      headSha: "sha-dup-2",
    });
    const tokenA = await mintToken(db, WORKSPACE_A);

    const ambiguous = await callRerun(db, tokenA.secret, { owner: "acme", repo: "dup", prNumber: 3 });
    expect(ambiguous.payload).toEqual({ ok: false, reason: "ambiguous" });
    expect(ambiguous.sent).toHaveLength(0);
    expect(rerunClaims(db)).toHaveLength(0);

    const sent: ReviewJobPayload[] = [];
    const chosen = await callRerun(
      db,
      tokenA.secret,
      { owner: "acme", repo: "dup", prNumber: 3, targetId: TARGET_A_DUP_1 },
      { sent },
    );
    expect(chosen.payload).toMatchObject({
      ok: true,
      status: "starting",
      headSha: "sha-dup-1",
      targetId: TARGET_A_DUP_1,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ targetId: TARGET_A_DUP_1, head_sha: "sha-dup-1" });
  });

  test("missing or blank head_sha returns no_head with zero enqueue", async () => {
    const db = rerunFixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    for (const headSha of [null, "", "   "]) {
      db.raw.prepare("UPDATE pull_requests SET head_sha = ? WHERE id = 'pr-rerun-1'").run(headSha);
      const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
      expect(result.payload, JSON.stringify(headSha)).toEqual({
        ok: false,
        reason: "no_head",
        targetId: TARGET_A_WIDGETS,
      });
      expect(result.sent).toHaveLength(0);
    }
    expect(rerunClaims(db)).toHaveLength(0);
  });

  test("deleted or missing app returns no_app with zero enqueue", async () => {
    const breakApp: Array<(db: TestD1) => void> = [
      (db) =>
        db.raw
          .prepare("UPDATE github_apps SET deleted_at = '2026-12-21T00:00:00.000Z' WHERE id = 'bot-a'")
          .run(),
      (db) => db.raw.prepare("DELETE FROM app_workspaces WHERE app_id = 'bot-a'").run(),
    ];
    for (const breakOne of breakApp) {
      const db = rerunFixture();
      breakOne(db);
      const tokenA = await mintToken(db, WORKSPACE_A);
      const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
      expect(result.payload).toEqual({
        ok: false,
        reason: "no_app",
        headSha: RERUN_HEAD_SHA,
        targetId: TARGET_A_WIDGETS,
      });
      expect(result.sent).toHaveLength(0);
    }
  });

  test("missing or removed installation returns no_installation with zero enqueue", async () => {
    const seedInstallation: Array<(db: TestD1) => void> = [
      () => {},
      (db) =>
        seedRerunInstallation(db, {
          appId: "bot-a",
          workspaceId: WORKSPACE_A,
          installationId: 12345,
          accountLogin: "acme",
          removed: true,
        }),
    ];
    for (const seedOne of seedInstallation) {
      const db = fixture();
      seedRerunPullRequest(db, {
        id: "pr-rerun-1",
        appId: "bot-a",
        targetId: TARGET_A_WIDGETS,
        owner: "acme",
        repo: "widgets",
        prNumber: 1,
        headSha: RERUN_HEAD_SHA,
      });
      seedOne(db);
      const tokenA = await mintToken(db, WORKSPACE_A);
      const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
      expect(result.payload).toEqual({
        ok: false,
        reason: "no_installation",
        headSha: RERUN_HEAD_SHA,
        targetId: TARGET_A_WIDGETS,
      });
      expect(result.sent).toHaveLength(0);
    }
  });

  test("operational pause returns operational_paused with zero enqueue", async () => {
    const db = rerunFixture();
    db.raw.prepare("UPDATE github_apps SET review_enabled = 0 WHERE id = 'bot-a'").run();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(result.payload).toEqual({
      ok: false,
      reason: "operational_paused",
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    expect(result.sent).toHaveLength(0);
  });

  test("business pause returns business_paused with zero enqueue", async () => {
    const db = rerunFixture();
    db.raw.prepare("UPDATE review_targets SET review_enabled = 0 WHERE id = ?").run(TARGET_A_WIDGETS);
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(result.payload).toEqual({
      ok: false,
      reason: "business_paused",
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    expect(result.sent).toHaveLength(0);
  });

  test("review_global off returns review_global_off with zero enqueue", async () => {
    const db = rerunFixture();
    db.raw
      .prepare(
        "INSERT INTO server_flags (key, enabled, updated_at, updated_by) VALUES ('review_global', 0, '2026-12-20T00:00:00.000Z', 'fixture')",
      )
      .run();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(result.payload).toEqual({
      ok: false,
      reason: "review_global_off",
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    expect(result.sent).toHaveLength(0);
  });

  test("missing queue, coordinator, or idempotency bindings return unconfigured with zero enqueue", async () => {
    const missingBindings: Array<Partial<Env>> = [
      { REVIEW_QUEUE: undefined },
      { PR_COORDINATOR: undefined },
      { IDEMPOTENCY_KV: undefined },
    ];
    for (const env of missingBindings) {
      const db = rerunFixture();
      const tokenA = await mintToken(db, WORKSPACE_A);
      const sent: ReviewJobPayload[] = [];
      const result = await callRerun(
        db,
        tokenA.secret,
        { owner: "acme", repo: "widgets", prNumber: 1 },
        { sent, env },
      );
      expect(result.payload, JSON.stringify(Object.keys(env))).toEqual({
        ok: false,
        reason: "unconfigured",
        headSha: RERUN_HEAD_SHA,
        targetId: TARGET_A_WIDGETS,
      });
      expect(result.sent).toHaveLength(0);
      expect(rerunClaims(db)).toHaveLength(0);
    }
  });

  test("review bot selection refusal returns the structured refusal reason with zero enqueue", async () => {
    const db = rerunFixture();
    db.raw
      .prepare("DELETE FROM app_install_bots WHERE github_app_id = 'bot-a' AND workspace_id = ?")
      .run(WORKSPACE_A);
    const tokenA = await mintToken(db, WORKSPACE_A);
    const result = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(result.payload).toEqual({
      ok: false,
      reason: NO_REVIEW_BOT_SKIP_REASON,
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    expect(result.sent).toHaveLength(0);
    expect(rerunClaims(db)).toHaveLength(0);
  });

  test("successful rerun enqueues one manual_rerun job attributed to the MCP token", async () => {
    const db = rerunFixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const sent: ReviewJobPayload[] = [];
    const result = await callRerun(
      db,
      tokenA.secret,
      { owner: "acme", repo: "widgets", prNumber: 1 },
      { sent },
    );
    expect(result.result.isError).toBeUndefined();
    expect(result.payload).toMatchObject({
      ok: true,
      status: "starting",
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    if (!result.payload.ok || result.payload.status !== "starting") {
      throw new Error(`unexpected rerun outcome: ${result.text}`);
    }
    const rerunRequestId = result.payload.rerunRequestId;
    expect(rerunRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      installation_id: 12345,
      owner: "acme",
      repo: "widgets",
      pr_number: 1,
      head_sha: RERUN_HEAD_SHA,
      action: "manual_rerun",
      triggered_by: "manual_rerun",
      rerun_request_id: rerunRequestId,
      botRef: { appId: "bot-a", botId: "bot-a" },
      targetId: TARGET_A_WIDGETS,
    });
    const claims = rerunClaims(db);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      id: rerunRequestId,
      app_id: "bot-a",
      target_id: TARGET_A_WIDGETS,
      workspace_id: WORKSPACE_A,
      installation_id: 12345,
      owner: "acme",
      repo: "widgets",
      pr_number: 1,
      head_sha: RERUN_HEAD_SHA,
      state: "active",
      requested_by: `mcp:${tokenA.id}`,
    });
  });

  test("a second rerun for the same head returns already_running with zero new enqueue", async () => {
    const db = rerunFixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const first = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(first.payload).toMatchObject({ ok: true, status: "starting" });
    expect(first.sent).toHaveLength(1);

    const second = await callRerun(db, tokenA.secret, { owner: "acme", repo: "widgets", prNumber: 1 });
    expect(second.payload).toEqual({
      ok: true,
      status: "already_running",
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    expect(second.sent).toHaveLength(0);
    expect(rerunClaims(db)).toHaveLength(1);
  });

  test("queue send failure returns retry and releases the claim", async () => {
    const db = rerunFixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const queue = {
      send: async () => {
        throw new Error("queue down");
      },
    } as unknown as Env["REVIEW_QUEUE"];
    const coordinator = {
      idFromName: (name: string) => name,
      get: () => null,
    } as unknown as Env["PR_COORDINATOR"];
    const result = await callTool<TriggerRerunOutcome>(
      db,
      tokenA.secret,
      "trigger_rerun",
      { owner: "acme", repo: "widgets", prNumber: 1 },
      { REVIEW_QUEUE: queue, PR_COORDINATOR: coordinator },
    );
    expect(result.payload).toEqual({
      ok: false,
      reason: "retry",
      headSha: RERUN_HEAD_SHA,
      targetId: TARGET_A_WIDGETS,
    });
    expect(rerunClaims(db)).toHaveLength(0);
  });
});

describe("self-hosted entitlement", () => {
  test("all four tools succeed without pro gating in self-hosted mode", async () => {
    const db = rerunFixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const selfHosted: Partial<Env> = { DEPLOYMENT_MODE: "self-hosted" };

    const rules = await callTool<{ scope: string }>(db, tokenA.secret, "get_review_rules", {}, selfHosted);
    expect(rules.res.status).toBe(200);
    expect(rules.result.isError).toBeUndefined();
    expect(rules.payload.scope).toBe("workspace");

    const feedback = await callTool<{ recorded: boolean; feedback: FeedbackRow }>(
      db,
      tokenA.secret,
      "record_finding_feedback",
      { reviewFindingId: "rf-a1", signal: "false_positive", note: "self-hosted check" },
      selfHosted,
    );
    expect(feedback.res.status).toBe(200);
    expect(feedback.result.isError).toBeUndefined();
    expect(feedback.payload.recorded).toBe(true);
    expect(feedback.payload.feedback.reviewFindingId).toBe("rf-a1");

    const candidates = await callTool<CandidatePayload>(
      db,
      tokenA.secret,
      "list_feedback_candidates",
      {},
      selfHosted,
    );
    expect(candidates.res.status).toBe(200);
    expect(candidates.result.isError).toBeUndefined();
    expect(candidates.payload.pathIgnore.map((candidate) => candidate.filePath)).toEqual(["src/app.ts"]);
    expect(candidates.payload.customRule.map((candidate) => candidate.key)).toEqual(["bug|must-fix"]);

    const rerun = await callRerun(
      db,
      tokenA.secret,
      { owner: "acme", repo: "widgets", prNumber: 1 },
      { env: selfHosted },
    );
    expect(rerun.res.status).toBe(200);
    expect(rerun.result.isError).toBeUndefined();
    expect(rerun.payload).toMatchObject({ ok: true, status: "starting", targetId: TARGET_A_WIDGETS });
    expect(rerun.sent).toHaveLength(1);
  });
});

describe("mcpApp execution context", () => {
  async function callListRepositories(
    executionCtx?: ExecutionContext,
  ): Promise<{ res: Response; body: RpcBody }> {
    const db = fixture();
    const tokenA = await mintToken(db, WORKSPACE_A);
    const request = new Request("https://worker.local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokenA.secret}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_repositories", arguments: {} },
      }),
    });
    const res =
      executionCtx === undefined
        ? await mcpApp.fetch(request, envFor(db))
        : await mcpApp.fetch(request, envFor(db), executionCtx);
    return { res, body: (await res.json()) as RpcBody };
  }

  test("list_repositories succeeds without an ExecutionContext and with one present", async () => {
    const fallback = await callListRepositories();
    expect(fallback.res.status).toBe(200);
    expect(fallback.body.error).toBeUndefined();
    const fallbackResult = fallback.body.result as ToolCallBody;
    expect(fallbackResult.isError).toBeUndefined();
    expect(JSON.parse(fallbackResult.content[0]?.text ?? "null")).toEqual({
      repositories: expect.any(Array),
    });

    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const present = await callListRepositories(ctx);
    expect(present.res.status).toBe(200);
    expect(present.body.error).toBeUndefined();
    const presentResult = present.body.result as ToolCallBody;
    expect(presentResult.isError).toBeUndefined();
    expect(JSON.parse(presentResult.content[0]?.text ?? "null")).toEqual({
      repositories: expect.any(Array),
    });
    await Promise.all(waits);
  });
});
