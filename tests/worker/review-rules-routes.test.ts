import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "review", "rules", "routes", "session", "32b!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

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

const TARGET_ACME = "target-acme";
const TARGET_OTHER = "target-other";

function fixture() {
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
    repoName: "api",
  });
  seedTarget(db, "bot-other", {
    id: TARGET_OTHER,
    workspaceId: "ws-other",
    repoOwner: "other",
    repoName: "repo",
  });
  return { db };
}

async function cookieFor(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

async function request(
  db: TestD1,
  method: "GET" | "PUT",
  path: string,
  login: string | null,
  body?: string,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = await cookieFor(login);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local${path}`, { method, headers, body }),
    envFor(db),
  );
}

const workspacePath = (ref: string) => `/dashboard/${ref}/api/settings/review-rules`;
const targetPath = (ref: string, targetId: string) =>
  `/dashboard/${ref}/api/targets/${targetId}/review-rules`;

const DEFAULT_RULES = {
  customRules: "",
  pathIgnoreGlobs: [],
  targetBranches: [],
  outputLanguage: "auto",
};

const ALL_INHERITED = {
  customRules: false,
  pathIgnoreGlobs: false,
  targetBranches: false,
  outputLanguage: false,
};

describe("workspace review-rules routes", () => {
  test("owner and admin read defaults and round-trip normalized updates", async () => {
    const { db } = fixture();

    const initial = await request(db, "GET", workspacePath("acme"), "owner-user");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual(DEFAULT_RULES);

    const saved = await request(
      db,
      "PUT",
      workspacePath("acme"),
      "admin-user",
      JSON.stringify({
        customRules: "  Require Conventional Commits  ",
        pathIgnoreGlobs: ["./dist/**", "/vendor/**", "dist/**"],
        targetBranches: [" main ", "release/*"],
        outputLanguage: "zh-CN",
      }),
    );
    expect(saved.status).toBe(200);
    const expected = {
      customRules: "Require Conventional Commits",
      pathIgnoreGlobs: ["dist/**", "vendor/**"],
      targetBranches: ["main", "release/*"],
      outputLanguage: "zh-CN",
    };
    expect(await saved.json()).toEqual(expected);

    const readBack = await request(db, "GET", workspacePath("acme"), "owner-user");
    expect(readBack.status).toBe(200);
    expect(await readBack.json()).toEqual(expected);

    const partial = await request(
      db,
      "PUT",
      workspacePath("acme"),
      "owner-user",
      JSON.stringify({ outputLanguage: "auto" }),
    );
    expect(partial.status).toBe(200);
    expect(await partial.json()).toEqual({ ...expected, outputLanguage: "auto" });
  });

  test("member is forbidden, unauthenticated redirects to login, unknown workspace is 404", async () => {
    const { db } = fixture();

    for (const res of [
      await request(db, "GET", workspacePath("acme"), "member-user"),
      await request(
        db,
        "PUT",
        workspacePath("acme"),
        "member-user",
        JSON.stringify({ customRules: "x" }),
      ),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }

    for (const res of [
      await request(db, "GET", workspacePath("acme"), null),
      await request(db, "PUT", workspacePath("acme"), null, JSON.stringify({ customRules: "x" })),
    ]) {
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/dashboard/login");
    }

    expect((await request(db, "GET", workspacePath("ws-missing"), "owner-user")).status).toBe(404);
    expect(
      (
        await request(
          db,
          "PUT",
          workspacePath("ws-missing"),
          "owner-user",
          JSON.stringify({ customRules: "x" }),
        )
      ).status,
    ).toBe(404);
    expect((await request(db, "GET", workspacePath("acme"), "outsider-user")).status).toBe(404);
  });

  test("invalid JSON, invalid values, and null workspace fields return 400 without overwriting", async () => {
    const { db } = fixture();
    await request(
      db,
      "PUT",
      workspacePath("acme"),
      "owner-user",
      JSON.stringify({ customRules: "keep me", outputLanguage: "en" }),
    );

    const invalidJson = await request(db, "PUT", workspacePath("acme"), "owner-user", "{not-json");
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: "invalid JSON body" });

    for (const badBody of [
      JSON.stringify({ customRules: null }),
      JSON.stringify({ pathIgnoreGlobs: null }),
      JSON.stringify({ targetBranches: null }),
      JSON.stringify({ outputLanguage: null }),
      JSON.stringify({ customRules: "x".repeat(4001) }),
      JSON.stringify({ customRules: 42 }),
      JSON.stringify({ pathIgnoreGlobs: "dist/**" }),
      JSON.stringify({ pathIgnoreGlobs: ["ok", ""] }),
      JSON.stringify({ pathIgnoreGlobs: ["x".repeat(201)] }),
      JSON.stringify({ pathIgnoreGlobs: Array.from({ length: 51 }, (_, i) => `dir${i}/**`) }),
      JSON.stringify({ targetBranches: "main" }),
      JSON.stringify({ targetBranches: ["main", "  "] }),
      JSON.stringify({ targetBranches: ["b".repeat(121)] }),
      JSON.stringify({ targetBranches: Array.from({ length: 31 }, (_, i) => `branch-${i}`) }),
      JSON.stringify({ outputLanguage: "xx" }),
      JSON.stringify({ unknownField: true }),
      JSON.stringify(["not", "an", "object"]),
    ]) {
      const res = await request(db, "PUT", workspacePath("acme"), "owner-user", badBody);
      expect(res.status, badBody).toBe(400);
      const errBody: unknown = await res.json();
      expect(
        typeof errBody === "object" &&
          errBody !== null &&
          "error" in errBody &&
          typeof errBody.error === "string",
        badBody,
      ).toBe(true);
    }

    const readBack = await request(db, "GET", workspacePath("acme"), "owner-user");
    expect(await readBack.json()).toEqual({
      ...DEFAULT_RULES,
      customRules: "keep me",
      outputLanguage: "en",
    });
  });
});

describe("target review-rules routes", () => {
  test("owner and admin read inherited state, override fields, and restore inherit with null", async () => {
    const { db } = fixture();
    await request(
      db,
      "PUT",
      workspacePath("acme"),
      "owner-user",
      JSON.stringify({
        customRules: "Workspace rules",
        pathIgnoreGlobs: ["dist/**"],
        targetBranches: ["main"],
        outputLanguage: "en",
      }),
    );

    const target = {
      target_id: TARGET_ACME,
      workspace_id: "ws-acme",
      repo_owner: "acme",
      repo_name: "api",
    };
    const defaults = {
      customRules: "Workspace rules",
      pathIgnoreGlobs: ["dist/**"],
      targetBranches: ["main"],
      outputLanguage: "en",
    };

    const initial = await request(db, "GET", targetPath("acme", TARGET_ACME), "admin-user");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      target,
      effective: defaults,
      defaults,
      overrides: ALL_INHERITED,
    });

    const overridden = await request(
      db,
      "PUT",
      targetPath("acme", TARGET_ACME),
      "admin-user",
      JSON.stringify({
        customRules: "  Repo rules  ",
        outputLanguage: "ja",
      }),
    );
    expect(overridden.status).toBe(200);
    expect(await overridden.json()).toEqual({
      target,
      effective: { ...defaults, customRules: "Repo rules", outputLanguage: "ja" },
      defaults,
      overrides: { ...ALL_INHERITED, customRules: true, outputLanguage: true },
    });

    const explicitEmpty = await request(
      db,
      "PUT",
      targetPath("acme", TARGET_ACME),
      "owner-user",
      JSON.stringify({ pathIgnoreGlobs: [], targetBranches: [] }),
    );
    expect(explicitEmpty.status).toBe(200);
    expect(await explicitEmpty.json()).toEqual({
      target,
      effective: {
        ...defaults,
        customRules: "Repo rules",
        pathIgnoreGlobs: [],
        targetBranches: [],
        outputLanguage: "ja",
      },
      defaults,
      overrides: {
        customRules: true,
        pathIgnoreGlobs: true,
        targetBranches: true,
        outputLanguage: true,
      },
    });

    const restored = await request(
      db,
      "PUT",
      targetPath("acme", TARGET_ACME),
      "owner-user",
      JSON.stringify({
        customRules: null,
        pathIgnoreGlobs: null,
        targetBranches: null,
        outputLanguage: null,
      }),
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({
      target,
      effective: defaults,
      defaults,
      overrides: ALL_INHERITED,
    });

    const readBack = await request(db, "GET", targetPath("acme", TARGET_ACME), "owner-user");
    expect(await readBack.json()).toEqual({
      target,
      effective: defaults,
      defaults,
      overrides: ALL_INHERITED,
    });
  });

  test("member is forbidden, unauthenticated redirects to login, unknown or foreign target is 404", async () => {
    const { db } = fixture();

    for (const res of [
      await request(db, "GET", targetPath("acme", TARGET_ACME), "member-user"),
      await request(
        db,
        "PUT",
        targetPath("acme", TARGET_ACME),
        "member-user",
        JSON.stringify({ customRules: "x" }),
      ),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }

    for (const res of [
      await request(db, "GET", targetPath("acme", TARGET_ACME), null),
      await request(
        db,
        "PUT",
        targetPath("acme", TARGET_ACME),
        null,
        JSON.stringify({ customRules: "x" }),
      ),
    ]) {
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/dashboard/login");
    }

    for (const [method, path, body] of [
      ["GET", targetPath("acme", "target-missing"), undefined],
      ["PUT", targetPath("acme", "target-missing"), JSON.stringify({ customRules: "x" })],
      ["GET", targetPath("acme", TARGET_OTHER), undefined],
      ["PUT", targetPath("acme", TARGET_OTHER), JSON.stringify({ customRules: "x" })],
    ] as const) {
      const res = await request(db, method, path, "owner-user", body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json()).toEqual({ error: "unknown target" });
    }

    for (const [method, path, body] of [
      ["GET", targetPath("ws-missing", TARGET_ACME), undefined],
      ["PUT", targetPath("ws-missing", TARGET_ACME), JSON.stringify({ customRules: "x" })],
    ] as const) {
      const res = await request(db, method, path, "owner-user", body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  test("invalid JSON and invalid target payloads return 400 without overwriting overrides", async () => {
    const { db } = fixture();
    await request(
      db,
      "PUT",
      targetPath("acme", TARGET_ACME),
      "owner-user",
      JSON.stringify({ customRules: "keep target rule" }),
    );

    const invalidJson = await request(
      db,
      "PUT",
      targetPath("acme", TARGET_ACME),
      "owner-user",
      "{not-json",
    );
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: "invalid JSON body" });

    for (const badBody of [
      JSON.stringify({ customRules: "x".repeat(4001) }),
      JSON.stringify({ customRules: 42 }),
      JSON.stringify({ pathIgnoreGlobs: [""] }),
      JSON.stringify({ pathIgnoreGlobs: ["y".repeat(201)] }),
      JSON.stringify({ pathIgnoreGlobs: Array.from({ length: 51 }, (_, i) => `dir${i}/**`) }),
      JSON.stringify({ targetBranches: [" "] }),
      JSON.stringify({ targetBranches: ["b".repeat(121)] }),
      JSON.stringify({ targetBranches: Array.from({ length: 31 }, (_, i) => `branch-${i}`) }),
      JSON.stringify({ outputLanguage: "xx" }),
      JSON.stringify({ unknownField: true }),
      JSON.stringify("not-an-object"),
    ]) {
      const res = await request(db, "PUT", targetPath("acme", TARGET_ACME), "owner-user", badBody);
      expect(res.status, badBody).toBe(400);
      const errBody: unknown = await res.json();
      expect(
        typeof errBody === "object" &&
          errBody !== null &&
          "error" in errBody &&
          typeof errBody.error === "string",
        badBody,
      ).toBe(true);
    }

    const readBack = await request(db, "GET", targetPath("acme", TARGET_ACME), "owner-user");
    const state: unknown = await readBack.json();
    expect(state).toMatchObject({
      effective: { customRules: "keep target rule" },
      overrides: { customRules: true },
    });
  });
});
