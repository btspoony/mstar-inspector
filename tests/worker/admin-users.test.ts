import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";

const SESSION_SECRET = ["test", "user", "list", "secret", "32-bytes"].join("-");
const OPERATOR = "Support-Bot";
const GRANT_HOLDER = "Regular-Member";
const STAMP = "2026-10-01T00:00:00.000Z";
const DAY_MS = 86_400_000;


function insertUser(db: TestD1, login: string): string {
  const id = crypto.randomUUID();
  db.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    )
    .run(id, login, STAMP);
  return id;
}

function insertWorkspace(db: TestD1, id: string, deletedAt: string | null): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    )
    .run(id, id, id, STAMP, deletedAt);
}

function insertMember(db: TestD1, workspaceId: string, userId: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
    )
    .run(workspaceId, userId, STAMP);
}

function insertGrant(
  db: TestD1,
  workspaceId: string,
  operatorLogin: string,
  expiresAt: string,
): void {
  db.raw
    .prepare(
      `INSERT INTO support_grants
         (id, workspace_id, operator_login, reason, granted_by, created_at, expires_at)
       VALUES (?, ?, ?, 'investigate', ?, ?, ?)`,
    )
    .run(crypto.randomUUID(), workspaceId, operatorLogin.toLowerCase(), OPERATOR, STAMP, expiresAt);
}

function at(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: {
      get: async () => null,
      put: async () => {},
    } as unknown as Env["IDEMPOTENCY_KV"],
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DEPLOYMENT_MODE: "self-hosted",
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
    ...overrides,
  } as unknown as Env;
}

async function api(db: TestD1, login: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  return worker.fetch(
    new Request("https://worker.local/_internal_admin/api/users", { headers }),
    envFor(db, { DEPLOYMENT_MODE: "saas" }),
  );
}

type UserRow = {
  login: string;
  createdAt: string;
  workspaceCount: number;
  isOperator: boolean;
  activeGrantCount: number;
};

async function usersByLogin(db: TestD1): Promise<Map<string, UserRow>> {
  const res = await api(db, OPERATOR);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { users: UserRow[] };
  return new Map(body.users.map((row) => [row.login, row]));
}


describe("GET /_internal_admin/api/users", () => {
  test("lists both users with the SQL-side counts and the env allowlist flag", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const holderId = insertUser(db, GRANT_HOLDER);

    insertWorkspace(db, "ws-live-1", null);
    insertWorkspace(db, "ws-live-2", null);
    insertWorkspace(db, "ws-deleted", STAMP);
    insertMember(db, "ws-live-1", holderId);
    insertMember(db, "ws-live-2", holderId);
    insertMember(db, "ws-deleted", holderId);

    insertGrant(db, "ws-live-1", GRANT_HOLDER, at(DAY_MS));
    insertGrant(db, "ws-live-2", GRANT_HOLDER, at(-DAY_MS));

    const users = await usersByLogin(db);

    expect(users.get(OPERATOR)).toEqual({
      login: OPERATOR,
      createdAt: STAMP,
      workspaceCount: 0,
      isOperator: true,
      activeGrantCount: 0,
    });
    expect(users.get(GRANT_HOLDER)).toEqual({
      login: GRANT_HOLDER,
      createdAt: STAMP,
      workspaceCount: 2,
      isOperator: false,
      activeGrantCount: 1,
    });
  });

  test("counts a duplicated (workspace, operator) pair once", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertUser(db, GRANT_HOLDER);
    insertWorkspace(db, "ws-live-1", null);
    insertGrant(db, "ws-live-1", GRANT_HOLDER, at(DAY_MS));
    insertGrant(db, "ws-live-1", GRANT_HOLDER, at(2 * DAY_MS));

    const users = await usersByLogin(db);

    expect(users.get(GRANT_HOLDER)?.activeGrantCount).toBe(1);
  });

  test("does not count an older live append that a newer expired row superseded", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertUser(db, GRANT_HOLDER);
    insertWorkspace(db, "ws-live-1", null);
    insertGrant(db, "ws-live-1", GRANT_HOLDER, at(DAY_MS));
    insertGrant(db, "ws-live-1", GRANT_HOLDER, at(-DAY_MS));

    const users = await usersByLogin(db);

    expect(users.get(GRANT_HOLDER)?.activeGrantCount).toBe(0);
  });

  test("answers a non-operator with 404", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);

    expect((await api(db, GRANT_HOLDER)).status).toBe(404);
    expect((await api(db, null)).status).toBe(404);
  });
});


type UsersBody = {
  users: UserRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
};

async function usersPage(db: TestD1, query = ""): Promise<Response> {
  const headers: Record<string, string> = {
    Cookie: `${SESSION_COOKIE}=${await createSessionValue(OPERATOR, null, SESSION_SECRET)}`,
  };
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin/api/users${query}`, { headers }),
    envFor(db, { DEPLOYMENT_MODE: "saas" }),
  );
}

async function usersBody(db: TestD1, query = ""): Promise<UsersBody> {
  const res = await usersPage(db, query);
  expect(res.status).toBe(200);
  return (await res.json()) as UsersBody;
}

function capturingDb(db: TestD1): { db: TestD1; sqls: string[] } {
  const sqls: string[] = [];
  return {
    db: {
      ...db,
      prepare(query: string) {
        sqls.push(query);
        return db.prepare(query);
      },
    },
    sqls,
  };
}

describe("GET /_internal_admin/api/users paging", () => {
  function pagedFixture(): TestD1 {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertUser(db, "zeta");
    insertUser(db, "Alpha");
    return db;
  }

  test("defaults to page 1 / limit 50 and answers the paging envelope", async () => {
    const db = pagedFixture();
    const body = await usersBody(db);
    expect(body.pagination).toEqual({ page: 1, limit: 50, total: 3, totalPages: 1 });
    expect(body.users.map((row) => row.login)).toEqual(["Alpha", OPERATOR, "zeta"]);
  });

  test("a page slices the rows and keeps the matching total", async () => {
    const db = pagedFixture();
    const body = await usersBody(db, "?page=2&limit=2");
    expect(body.users.map((row) => row.login)).toEqual(["zeta"]);
    expect(body.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
  });

  test("q filters the login case-insensitively through instr", async () => {
    const db = pagedFixture();
    const captured = capturingDb(db);
    const body = await usersBody(captured.db, "?q=ALP");
    expect(body.users.map((row) => row.login)).toEqual(["Alpha"]);
    expect(body.pagination.total).toBe(1);
    expect(captured.sqls.some((sql) => /instr\(lower\(/i.test(sql))).toBe(true);
    expect(captured.sqls.some((sql) => /\bLIKE\b/i.test(sql))).toBe(false);
  });

  test("invalid page, limit and an oversized q are 400", async () => {
    const db = pagedFixture();
    expect((await usersPage(db, "?page=0")).status).toBe(400);
    expect((await usersPage(db, "?page=x")).status).toBe(400);
    expect((await usersPage(db, "?limit=0")).status).toBe(400);
    expect((await usersPage(db, `?q=${"x".repeat(201)}`)).status).toBe(400);
    expect((await usersPage(db, "?limit=1000")).status).toBe(200);
  });
});
