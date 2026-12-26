import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { MemberCapError, resolveWorkspacePlan } from "../../src/dashboard/entitlement";
import { createInvite } from "../../src/dashboard/invite-store";
import { setWorkspaceSlug } from "../../src/admin/workspaces";
import { officialWorkspaceIdStatement } from "../../src/dashboard/runtime-config-store";
import type { DashboardD1 } from "../../src/dashboard/users";

const SESSION_SECRET = ["test", "workspace", "plan", "secret", "32-bytes"].join("-");
const OPERATOR = "Support-Bot";
const MEMBER = "regular-member";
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

function insertWorkspace(
  db: TestD1,
  row: { id: string; name: string; createdAt: string; createdBy?: string | null; slug?: string },
): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .run(row.id, row.slug ?? row.id, row.name, row.createdBy ?? null, row.createdAt);
}

function insertMember(
  db: TestD1,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member",
): void {
  db.raw
    .prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(workspaceId, userId, role, STAMP);
}

function insertInvite(
  db: TestD1,
  row: { workspaceId: string; login: string; expiresAt: string },
): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_invites
         (id, workspace_id, github_login, role, status, invited_by, created_at, expires_at, accepted_at)
       VALUES (?, ?, ?, 'member', 'pending', NULL, ?, ?, NULL)`,
    )
    .run(crypto.randomUUID(), row.workspaceId, row.login, STAMP, row.expiresAt);
}

function insertSubscription(db: TestD1, workspaceId: string, planId: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES (?, ?, 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
    )
    .run(workspaceId, planId, STAMP, STAMP);
}

function count(db: TestD1, sql: string): number {
  const row = db.raw.prepare(sql).get() as { n: number } | null;
  return row?.n ?? 0;
}

function subscriptionOf(
  db: TestD1,
  workspaceId: string,
): { plan_id: string; status: string; updated_at: string } | null {
  return db.raw
    .prepare(
      "SELECT plan_id, status, updated_at FROM workspace_subscriptions WHERE workspace_id = ?",
    )
    .get(workspaceId) as { plan_id: string; status: string; updated_at: string } | null;
}

type AuditRow = {
  action: string;
  actor_login: string;
  target_type: string;
  target_id: string;
  detail_json: string | null;
};

function auditRows(db: TestD1): AuditRow[] {
  return db.raw
    .prepare(
      `SELECT action, actor_login, target_type, target_id, detail_json
         FROM platform_audit_events ORDER BY rowid`,
    )
    .all() as AuditRow[];
}

function liveFromNow(): string {
  return new Date(Date.now() + DAY_MS).toISOString();
}

function lapsedFromNow(): string {
  return new Date(Date.now() - DAY_MS).toISOString();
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

async function api(
  db: TestD1,
  init: {
    method: "GET" | "PATCH" | "POST";
    path: string;
    body?: string;
    login?: string | null;
    mode?: "saas" | "self-hosted";
  },
): Promise<Response> {
  const login = init.login === undefined ? OPERATOR : init.login;
  const headers: Record<string, string> = {};
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin${init.path}`, {
      method: init.method,
      headers,
      body: init.body,
    }),
    envFor(db, { DEPLOYMENT_MODE: init.mode ?? "saas" }),
  );
}

async function listOf(db: TestD1): Promise<Array<Record<string, unknown>>> {
  const res = await api(db, { method: "GET", path: "/api/workspaces" });
  expect(res.status).toBe(200);
  return ((await res.json()) as { workspaces: Array<Record<string, unknown>> }).workspaces;
}


describe("GET /_internal_admin/api/workspaces", () => {
  test("returns owner, live counts, resolved plan and creation stamp", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const aliceId = insertUser(db, "alice");
    const bobId = insertUser(db, "bob");
    insertUser(db, "carol");
    insertUser(db, "dave");

    insertWorkspace(db, {
      id: "ws-alpha",
      name: "Alpha",
      createdBy: aliceId,
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    insertMember(db, "ws-alpha", aliceId, "owner");
    insertMember(db, "ws-alpha", bobId, "member");
    insertInvite(db, { workspaceId: "ws-alpha", login: "carol", expiresAt: liveFromNow() });
    insertInvite(db, { workspaceId: "ws-alpha", login: "dave", expiresAt: lapsedFromNow() });
    insertSubscription(db, "ws-alpha", "pro");

    insertWorkspace(db, {
      id: "ws-beta",
      name: "Beta",
      createdAt: "2026-10-02T00:00:00.000Z",
    });

    insertWorkspace(db, {
      id: "ws-gamma",
      name: "Gamma",
      createdAt: "2026-10-03T00:00:00.000Z",
    });
    insertSubscription(db, "ws-gamma", "unlimited");

    expect(await listOf(db)).toEqual([
      {
        id: "default",
        name: "Default",
        slug: "default",
        ownerLogin: null,
        memberCount: 0,
        pendingInviteCount: 0,
        planId: "free",
        planName: "Free",
        includedMembers: 5,
        createdAt: "2026-10-21T00:00:00.000Z",
      },
      {
        id: "ws-gamma",
        name: "Gamma",
        slug: "ws-gamma",
        ownerLogin: null,
        memberCount: 0,
        pendingInviteCount: 0,
        planId: "unlimited",
        planName: "Unlimited",
        includedMembers: null,
        createdAt: "2026-10-03T00:00:00.000Z",
      },
      {
        id: "ws-beta",
        name: "Beta",
        slug: "ws-beta",
        ownerLogin: null,
        memberCount: 0,
        pendingInviteCount: 0,
        planId: "free",
        planName: "Free",
        includedMembers: 5,
        createdAt: "2026-10-02T00:00:00.000Z",
      },
      {
        id: "ws-alpha",
        name: "Alpha",
        slug: "ws-alpha",
        ownerLogin: "alice",
        memberCount: 2,
        pendingInviteCount: 1,
        planId: "pro",
        planName: "Pro",
        includedMembers: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    ]);
  });

  test("the seat cap is the catalogue's value, and NULL stays null", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "pro");
    insertWorkspace(db, { id: "ws-gamma", name: "Gamma", createdAt: STAMP });
    insertSubscription(db, "ws-gamma", "unlimited");

    const rows = await listOf(db);
    const catalogue = db.raw.prepare("SELECT id, included_members FROM plans").all() as Array<{
      id: string;
      included_members: number | null;
    }>;
    const capOf = (id: string) => catalogue.find((plan) => plan.id === id)?.included_members;

    expect(rows.find((row) => row.id === "ws-gamma")).toMatchObject({
      planId: "unlimited",
      includedMembers: null,
    });
    expect(rows.find((row) => row.id === "ws-alpha")?.includedMembers).toBe(capOf("pro"));
    expect(capOf("unlimited")).toBeNull();
  });
});


describe("PATCH /_internal_admin/api/workspaces/:id/plan", () => {
  test("assigning pro then unlimited changes what the workspace resolves to", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    expect(await resolveWorkspacePlan(db, "ws-alpha", "saas")).toMatchObject({
      id: "free",
      includedMembers: 5,
    });

    const pro = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/plan",
      body: JSON.stringify({ planId: "pro" }),
    });
    expect(pro.status).toBe(200);
    expect(await pro.json()).toEqual({ workspaceId: "ws-alpha", planId: "pro" });
    expect(await resolveWorkspacePlan(db, "ws-alpha", "saas")).toMatchObject({
      id: "pro",
      includedMembers: null,
    });

    const unlimited = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/plan",
      body: JSON.stringify({ planId: "unlimited" }),
    });
    expect(unlimited.status).toBe(200);
    expect(await resolveWorkspacePlan(db, "ws-alpha", "saas")).toMatchObject({
      id: "unlimited",
      includedMembers: null,
    });

    expect(auditRows(db)).toEqual([
      {
        action: "workspace.plan.set",
        actor_login: OPERATOR,
        target_type: "workspace",
        target_id: "ws-alpha",
        detail_json: JSON.stringify({ before: "free", after: "pro" }),
      },
      {
        action: "workspace.plan.set",
        actor_login: OPERATOR,
        target_type: "workspace",
        target_id: "ws-alpha",
        detail_json: JSON.stringify({ before: "pro", after: "unlimited" }),
      },
    ]);

    const row = (await listOf(db)).find((workspace) => workspace.id === "ws-alpha");
    expect(row?.planId).toBe("unlimited");
  });

  test("an unknown plan id is 400 and writes nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "pro");

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/plan",
      body: JSON.stringify({ planId: "enterprise" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'unknown planId "enterprise": the plans catalogue has no such row',
    });
    expect(subscriptionOf(db, "ws-alpha")).toEqual({
      plan_id: "pro",
      status: "active",
      updated_at: STAMP,
    });
    expect(auditRows(db)).toEqual([]);
  });

  test("a malformed body and an unknown workspace are refusals with no write", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);

    const malformed = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/plan",
      body: JSON.stringify({ plan: "pro" }),
    });
    expect(malformed.status).toBe(400);

    const unknownWorkspace = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-gone/plan",
      body: JSON.stringify({ planId: "pro" }),
    });
    expect(unknownWorkspace.status).toBe(404);
    expect(await unknownWorkspace.json()).toEqual({ error: "workspace not found" });

    expect(count(db, "SELECT COUNT(*) AS n FROM workspace_subscriptions")).toBe(0);
    expect(auditRows(db)).toEqual([]);
  });

  test("a downgrade below the member count succeeds, keeps members, blocks the next invite", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    const ownerId = insertUser(db, "alice");
    insertWorkspace(db, { id: "ws-six", name: "Six", createdBy: ownerId, createdAt: STAMP });
    insertMember(db, "ws-six", ownerId, "owner");
    for (const login of ["m1", "m2", "m3", "m4", "m5"]) {
      insertMember(db, "ws-six", insertUser(db, login), "member");
    }
    insertSubscription(db, "ws-six", "unlimited");

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-six/plan",
      body: JSON.stringify({ planId: "free" }),
    });
    expect(res.status).toBe(200);
    expect(await resolveWorkspacePlan(db, "ws-six", "saas")).toMatchObject({
      id: "free",
      includedMembers: 5,
    });
    expect(count(db, "SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = 'ws-six'")).toBe(
      6,
    );
    expect(auditRows(db)).toEqual([
      {
        action: "workspace.plan.set",
        actor_login: OPERATOR,
        target_type: "workspace",
        target_id: "ws-six",
        detail_json: JSON.stringify({ before: "unlimited", after: "free" }),
      },
    ]);

    const blockedInvite = createInvite(
      db,
      {
        workspaceId: "ws-six",
        login: "newcomer",
        role: "member",
        invitedBy: ownerId,
        now: STAMP,
        expiresAt: liveFromNow(),
      },
      "saas",
    );
    await expect(blockedInvite).rejects.toThrow(MemberCapError);
    expect(count(db, "SELECT COUNT(*) AS n FROM workspace_invites WHERE workspace_id = 'ws-six'")).toBe(
      0,
    );
  });
});


function slugOf(db: TestD1, workspaceId: string): string | null {
  const row = db.raw
    .prepare("SELECT slug FROM workspaces WHERE id = ?")
    .get(workspaceId) as { slug: string } | null;
  return row?.slug ?? null;
}

describe("PATCH /_internal_admin/api/workspaces/:id/slug", () => {
  test("200 renames the slug and appends one audit row with the before/after pair", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/slug",
      body: JSON.stringify({ slug: "acme-hq" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaceId: "ws-alpha", slug: "acme-hq" });
    expect(slugOf(db, "ws-alpha")).toBe("acme-hq");
    expect(auditRows(db)).toEqual([
      {
        action: "workspace.slug.set",
        actor_login: OPERATOR,
        target_type: "workspace",
        target_id: "ws-alpha",
        detail_json: JSON.stringify({ before: "ws-alpha", after: "acme-hq" }),
      },
    ]);
    expect((await listOf(db)).find((row) => row.id === "ws-alpha")?.slug).toBe("acme-hq");
  });

  test("an invalid shape is 400 and writes nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    for (const body of [{}, { slug: "" }, { slug: "A" }, { slug: "-acme" }, { slug: "acme_hq" }, { slug: "a".repeat(40) }]) {
      const res = await api(db, {
        method: "PATCH",
        path: "/api/workspaces/ws-alpha/slug",
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(slugOf(db, "ws-alpha")).toBe("ws-alpha");
    expect(auditRows(db)).toEqual([]);
  });

  test("a reserved word is 409 and writes nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/slug",
      body: JSON.stringify({ slug: "members" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("reserved");
    expect(slugOf(db, "ws-alpha")).toBe("ws-alpha");
    expect(auditRows(db)).toEqual([]);
  });

  test("a slug another workspace holds is 409, case-insensitively", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertWorkspace(db, { id: "ws-beta", name: "Beta", createdAt: STAMP, slug: "Taken-One" });

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/slug",
      body: JSON.stringify({ slug: "taken-one" }),
    });
    expect(res.status).toBe(409);
    expect(slugOf(db, "ws-alpha")).toBe("ws-alpha");
    expect(auditRows(db)).toEqual([]);
  });

  test("a slug equal to another workspace's id is 409", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertWorkspace(db, { id: "ws-beta", name: "Beta", createdAt: STAMP, slug: "beta-hq" });

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-beta/slug",
      body: JSON.stringify({ slug: "ws-alpha" }),
    });
    expect(res.status).toBe(409);
    expect(slugOf(db, "ws-beta")).toBe("beta-hq");
    expect(auditRows(db)).toEqual([]);
  });

  test("an unknown workspace id is 404 with no write", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-ghost/slug",
      body: JSON.stringify({ slug: "acme-hq" }),
    });
    expect(res.status).toBe(404);
    expect(auditRows(db)).toEqual([]);
  });

  test("a driver UNIQUE violation maps to slug_taken, any other driver error is rethrown", async () => {
    const failingBatch = (message: string): DashboardD1 =>
      ({
        prepare: () => ({ bind: () => ({}) }),
        batch: async () => {
          throw new Error(message);
        },
      }) as unknown as DashboardD1;
    const input = { workspaceId: "ws-alpha", slug: "acme-hq", actorLogin: OPERATOR, now: STAMP };

    expect(
      await setWorkspaceSlug(failingBatch("D1_ERROR: UNIQUE constraint failed: workspaces.slug"), input),
    ).toEqual({ kind: "slug_taken" });
    await expect(setWorkspaceSlug(failingBatch("D1_ERROR: network unavailable"), input)).rejects.toThrow(
      "network unavailable",
    );
  });
});


describe("the workspace routes answer only an allowlisted operator on saas", () => {
  test("a member, an unauthenticated caller and the self-hosted mode get 404 with no write", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertUser(db, MEMBER);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    const patch = { method: "PATCH" as const, path: "/api/workspaces/ws-alpha/plan" as const };
    const slugPatch = { method: "PATCH" as const, path: "/api/workspaces/ws-alpha/slug" as const };
    const slugBody = JSON.stringify({ slug: "acme-hq" });

    expect((await api(db, { ...patch, login: MEMBER, body: JSON.stringify({ planId: "pro" }) })).status).toBe(404);
    expect((await api(db, { ...patch, login: null, body: JSON.stringify({ planId: "pro" }) })).status).toBe(404);
    expect((await api(db, { ...patch, mode: "self-hosted", body: JSON.stringify({ planId: "pro" }) })).status).toBe(404);

    expect((await api(db, { ...slugPatch, login: MEMBER, body: slugBody })).status).toBe(404);
    expect((await api(db, { ...slugPatch, login: null, body: slugBody })).status).toBe(404);
    expect((await api(db, { ...slugPatch, mode: "self-hosted", body: slugBody })).status).toBe(404);
    expect(slugOf(db, "ws-alpha")).toBe("ws-alpha");

    expect((await api(db, { method: "GET", path: "/api/workspaces", login: MEMBER })).status).toBe(404);
    expect((await api(db, { method: "GET", path: "/api/workspaces", login: null })).status).toBe(404);
    expect((await api(db, { method: "GET", path: "/api/workspaces", mode: "self-hosted" })).status).toBe(404);

    expect(count(db, "SELECT COUNT(*) AS n FROM workspace_subscriptions")).toBe(0);
    expect(auditRows(db)).toEqual([]);
  });
});

describe("PATCH /_internal_admin/api/official-workspace", () => {
  function insertApp(db: TestD1, id: string, githubAppId: number, owner: string | null): void {
    db.raw
      .prepare(
        `INSERT INTO github_apps
           (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
            status, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'enc', 'enc', 'acme', 'active', NULL, ?, ?)`,
      )
      .run(id, githubAppId, id, STAMP, STAMP);
    if (owner !== null) {
      db.raw.prepare("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)").run(id, owner);
    }
  }

  function storedDefault(db: TestD1, workspaceId: string): string | null {
    return (
      db.raw.prepare("SELECT default_app_id FROM workspaces WHERE id = ?").get(workspaceId) as {
        default_app_id: string | null;
      }
    ).default_app_id;
  }

  function officialId(db: TestD1): string | null {
    return (
      db.raw
        .prepare("SELECT value FROM review_runtime_settings WHERE key = 'platform.official_workspace_id'")
        .get() as { value: string } | null
    )?.value ?? null;
  }

  const path = "/api/official-workspace" as const;
  const setBody = JSON.stringify({ workspaceId: "ws-alpha" });

  test("a stored default App is published and designated with both audit rows", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "pro");
    insertApp(db, "app-alpha", 7301, "ws-alpha");
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-alpha' WHERE id = 'ws-alpha'").run();

    const res = await api(db, { method: "PATCH", path, body: setBody });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaceId: "ws-alpha" });
    expect(officialId(db)).toBe("ws-alpha");

    const app = db.raw.prepare("SELECT scope FROM github_apps WHERE id = 'app-alpha'").get() as {
      scope: string;
    };
    expect(app.scope).toBe("shared");
    expect(auditRows(db).map((row) => `${row.action} ${row.target_id}`)).toEqual([
      "runtime.official_workspace.set platform.official_workspace_id",
      "runtime.app_scope.set app-alpha",
    ]);
  });

  test("a target with no stored default App answers a 409 carrying the code and writes nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "pro");

    const res = await api(db, { method: "PATCH", path, body: setBody });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "the workspace has no default App — choose one before designating it",
      code: "official_workspace_requires_default_app",
    });
    expect(officialId(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("a Free target answers the paid-plan refusal and writes nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "free");
    insertApp(db, "app-alpha", 7304, "ws-alpha");
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-alpha' WHERE id = 'ws-alpha'").run();

    const res = await api(db, { method: "PATCH", path, body: setBody });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        "the Free plan reviews through the platform App, so it cannot be the official workspace — move it to a paid plan first",
      code: "official_workspace_requires_paid_plan",
    });
    expect(storedDefault(db, "ws-alpha")).toBe("app-alpha");
    expect(officialId(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("a target that only installs its default App answers the not-owned 409 and writes nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "pro");
    insertApp(db, "app-alien", 7302, null);
    db.raw
      .prepare("INSERT INTO app_installations (github_app_id, workspace_id, created_at) VALUES (?, ?, ?)")
      .run("app-alien", "ws-alpha", STAMP);
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-alien' WHERE id = 'ws-alpha'").run();

    const res = await api(db, { method: "PATCH", path, body: setBody });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "the workspace installs its default App but does not own it, so it cannot be shared",
      code: "official_workspace_default_app_not_owned",
    });
    expect(storedDefault(db, "ws-alpha")).toBe("app-alien");
    expect(officialId(db)).toBeNull();
    expect(auditRows(db)).toEqual([]);
  });

  test("clearing a broken designation succeeds and leaves the App shared", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });
    insertSubscription(db, "ws-alpha", "pro");
    insertApp(db, "app-alpha", 7303, "ws-alpha");
    db.raw.prepare("UPDATE workspaces SET default_app_id = 'app-alpha' WHERE id = 'ws-alpha'").run();
    expect((await api(db, { method: "PATCH", path, body: setBody })).status).toBe(200);

    // The operator then breaks the pair; clearing must still be the escape hatch.
    db.raw.prepare("UPDATE workspaces SET default_app_id = NULL WHERE id = 'ws-alpha'").run();
    const res = await api(db, { method: "PATCH", path, body: JSON.stringify({ workspaceId: null }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaceId: null });
    expect(officialId(db)).toBeNull();

    const app = db.raw.prepare("SELECT scope FROM github_apps WHERE id = 'app-alpha'").get() as {
      scope: string;
    };
    expect(app.scope).toBe("shared");
  });
});


type WorkspacesBody = {
  workspaces: Array<Record<string, unknown>>;
  officialWorkspaceId: string | null;
  officialWorkspaceName: string | null;
  pagination: { page: number; limit: number; total: number; totalPages: number };
};

async function pageOf(db: TestD1, path = "/api/workspaces"): Promise<WorkspacesBody> {
  const res = await api(db, { method: "GET", path });
  expect(res.status).toBe(200);
  return (await res.json()) as WorkspacesBody;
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

describe("GET /_internal_admin/api/workspaces paging", () => {
  function pagedFixture(): TestD1 {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-guild", name: "Guild Hall", slug: "guild-hall", createdAt: "2026-10-04T00:00:00.000Z" });
    insertWorkspace(db, { id: "ws-beta", name: "Beta", createdAt: "2026-10-03T00:00:00.000Z" });
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: "2026-10-02T00:00:00.000Z" });
    return db;
  }

  test("defaults to page 1 / limit 50 and answers the paging envelope beside officialWorkspaceId", async () => {
    const db = pagedFixture();
    const body = await pageOf(db);
    expect(body.pagination).toEqual({ page: 1, limit: 50, total: 4, totalPages: 1 });
    expect(body.workspaces.map((row) => row.id)).toEqual(["default", "ws-guild", "ws-beta", "ws-alpha"]);
    expect(body.officialWorkspaceId).toBeNull();
    expect(body.officialWorkspaceName).toBeNull();
  });

  test("names the designation from the server even when it is not on the page", async () => {
    const db = pagedFixture();
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', 'ws-alpha', ?, ?)`,
      )
      .run(STAMP, OPERATOR);

    const body = await pageOf(db, "/api/workspaces?page=1&limit=2");
    expect(body.workspaces.map((row) => row.id)).toEqual(["default", "ws-guild"]);
    expect(body.officialWorkspaceId).toBe("ws-alpha");
    expect(body.officialWorkspaceName).toBe("Alpha");
  });

  test("the designation read reuses the exported statement, name projection included", async () => {
    const db = pagedFixture();
    db.raw
      .prepare(
        `INSERT INTO review_runtime_settings (key, value, updated_at, updated_by)
         VALUES ('platform.official_workspace_id', 'ws-alpha', ?, ?)`,
      )
      .run(STAMP, OPERATOR);

    const capture = capturingDb(db);
    const body = await pageOf(capture.db);
    expect(body.officialWorkspaceName).toBe("Alpha");

    const shared = capturingDb(db);
    officialWorkspaceIdStatement(shared.db);
    const designationSql = shared.sqls[0]!;
    expect(designationSql).toContain("w.name AS name");
    // One statement — the exported one — answers the designation here: a
    // second copy of the join/filter would show up twice in the same read.
    expect(capture.sqls.filter((sql) => sql === designationSql)).toHaveLength(1);
  });

  test("a page slices the rows while the total stays the unfiltered count", async () => {
    const db = pagedFixture();
    const first = await pageOf(db, "/api/workspaces?page=1&limit=2");
    const second = await pageOf(db, "/api/workspaces?page=2&limit=2");
    expect(first.workspaces.map((row) => row.id)).toEqual(["default", "ws-guild"]);
    expect(second.workspaces.map((row) => row.id)).toEqual(["ws-beta", "ws-alpha"]);
    expect(first.pagination).toEqual({ page: 1, limit: 2, total: 4, totalPages: 2 });
    expect(second.pagination).toEqual({ page: 2, limit: 2, total: 4, totalPages: 2 });
  });

  test("q filters case-insensitively on name, slug, id and owner, and the total follows", async () => {
    const db = pagedFixture();
    const aliceId = insertUser(db, "alice");
    insertMember(db, "ws-guild", aliceId, "owner");

    const byName = await pageOf(db, "/api/workspaces?q=GUILD%20hall");
    expect(byName.workspaces.map((row) => row.id)).toEqual(["ws-guild"]);
    expect(byName.pagination).toEqual({ page: 1, limit: 50, total: 1, totalPages: 1 });

    const bySlug = await pageOf(db, "/api/workspaces?q=guild-hall");
    expect(bySlug.workspaces.map((row) => row.id)).toEqual(["ws-guild"]);

    const byId = await pageOf(db, "/api/workspaces?q=WS-BETA");
    expect(byId.workspaces.map((row) => row.id)).toEqual(["ws-beta"]);

    const byOwner = await pageOf(db, "/api/workspaces?q=ALICE");
    expect(byOwner.workspaces.map((row) => row.id)).toEqual(["ws-guild"]);
  });

  test("a page beyond the last one is empty and still reports the total", async () => {
    const db = pagedFixture();
    const body = await pageOf(db, "/api/workspaces?page=9&limit=2");
    expect(body.workspaces).toEqual([]);
    expect(body.pagination).toEqual({ page: 9, limit: 2, total: 4, totalPages: 2 });
  });

  test("a limit above the ceiling is clamped instead of refused", async () => {
    const db = pagedFixture();
    const body = await pageOf(db, "/api/workspaces?limit=1000");
    expect(body.pagination.limit).toBe(200);
  });

  test("invalid page, limit and an oversized q are 400 with the offending field named", async () => {
    const db = pagedFixture();
    for (const path of ["/api/workspaces?page=0", "/api/workspaces?page=abc", "/api/workspaces?page="]) {
      const res = await api(db, { method: "GET", path });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "page must be a positive integer" });
    }
    for (const path of ["/api/workspaces?limit=0", "/api/workspaces?limit=1.5"]) {
      const res = await api(db, { method: "GET", path });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "limit must be a positive integer" });
    }
    const res = await api(db, { method: "GET", path: `/api/workspaces?q=${"x".repeat(201)}` });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "q must be 200 characters or fewer" });
  });

  test("search filters with instr(lower(...)) and never LIKE", async () => {
    const db = pagedFixture();
    const captured = capturingDb(db);
    const body = await pageOf(captured.db, "/api/workspaces?q=guild");
    expect(body.workspaces.map((row) => row.id)).toEqual(["ws-guild"]);
    expect(captured.sqls.some((sql) => /instr\(lower\(/i.test(sql))).toBe(true);
    expect(captured.sqls.some((sql) => /\bLIKE\b/i.test(sql))).toBe(false);
  });
});

describe("POST /_internal_admin/api/workspaces/:id/credit-grants", () => {
  test("201 mints one audited comp lot and never a top-up purchase", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    const res = await api(db, {
      method: "POST",
      path: "/api/workspaces/ws-alpha/credit-grants",
      body: JSON.stringify({
        amountMicros: 25_000_000,
        expiresAt: "2027-01-05T00:00:00.000Z",
        reason: "support courtesy",
      }),
    });
    expect(res.status).toBe(201);
    type GrantResponse = { grantId: string; workspaceId: string; amountMicros: number; expiresAt: string | null };
    const body = (await res.json()) as GrantResponse;
    expect(Object.keys(body).sort()).toEqual(["amountMicros", "expiresAt", "grantId", "workspaceId"]);
    expect(body.amountMicros).toBe(25_000_000);

    const lots = db.raw
      .prepare("SELECT id, source, granted_micros, remaining_micros, expires_at FROM billing_credit_lots")
      .all() as Array<{ id: string; source: string; granted_micros: number; remaining_micros: number; expires_at: string | null }>;
    expect(lots).toEqual([
      {
        id: `comp:${body.grantId}`,
        source: "comp",
        granted_micros: 25_000_000,
        remaining_micros: 25_000_000,
        expires_at: "2027-01-05T00:00:00.000Z",
      },
    ]);
    expect(auditRows(db).map((row) => row.action)).toEqual(["workspace.credit.grant"]);
  });

  test("a malformed amount, a missing reason, a past expiry and an unknown workspace write nothing", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    const bodies: unknown[] = [
      { reason: "no amount" },
      { amountMicros: 0, reason: "zero" },
      { amountMicros: -5, reason: "negative" },
      { amountMicros: 1.5, reason: "fraction" },
      { amountMicros: 1000 },
      { amountMicros: 1000, reason: "   " },
      { amountMicros: 1000, reason: "past", expiresAt: "2020-01-01T00:00:00.000Z" },
      { amountMicros: 1000, reason: "junk", expiresAt: "not-a-time" },
    ];
    for (const body of bodies) {
      const res = await api(db, {
        method: "POST",
        path: "/api/workspaces/ws-alpha/credit-grants",
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const unknown = await api(db, {
      method: "POST",
      path: "/api/workspaces/ws-ghost/credit-grants",
      body: JSON.stringify({ amountMicros: 1000, reason: "why" }),
    });
    expect(unknown.status).toBe(404);

    // A reason the canonical contract refuses is a client error, never a 500.
    const tooLong = await api(db, {
      method: "POST",
      path: "/api/workspaces/ws-alpha/credit-grants",
      body: JSON.stringify({ amountMicros: 1000, reason: "x".repeat(501) }),
    });
    expect(tooLong.status).toBe(400);
    expect(((await tooLong.json()) as { error: string }).error).toContain("invalid credit grant");

    expect(count(db, "SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM billing_events")).toBe(0);
    expect(auditRows(db)).toEqual([]);
  });
});

describe("operator plan assignment resets the provider period", () => {
  test("a refunded, past-due, canceled workspace starts current on the new plan and keeps its lots", async () => {
    const db = createMigratedTestD1();
    insertUser(db, OPERATOR);
    insertWorkspace(db, { id: "ws-alpha", name: "Alpha", createdAt: STAMP });

    db.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at, subscription_ref,
           catalog_version_id, current_period_start, current_period_end,
           cancel_at_period_end, payment_status, grace_until, refunded_cents
         ) VALUES (?, 'pro', 'active', ?, ?, 'sub-1', NULL, ?, ?, 1, 'past_due', ?, 1500)`,
      )
      .run("ws-alpha", STAMP, STAMP, STAMP, liveFromNow(), liveFromNow());
    for (const [id, source, remaining, sequence] of [
      ["comp:kept", "comp", 400_000, 1],
      ["subscription:sub-1", "subscription", 900_000, 2],
      ["topup:kept", "top_up", 300_000, 3],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO billing_credit_lots (
             id, workspace_id, source, granted_micros, remaining_micros, expires_at,
             sequence, catalog_version_id, source_ref, created_at
           ) VALUES (?, 'ws-alpha', ?, ?, ?, NULL, ?, NULL, NULL, ?)`,
        )
        .run(id, source, remaining, remaining, sequence, STAMP);
    }

    const res = await api(db, {
      method: "PATCH",
      path: "/api/workspaces/ws-alpha/plan",
      body: JSON.stringify({ planId: "unlimited" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaceId: "ws-alpha", planId: "unlimited" });

    const row = db.raw
      .prepare(
        `SELECT plan_id, status, subscription_ref, catalog_version_id, current_period_start,
                current_period_end, cancel_at_period_end, payment_status, grace_until, refunded_cents
           FROM workspace_subscriptions WHERE workspace_id = 'ws-alpha'`,
      )
      .get("ws-alpha");
    expect(row).toEqual({
      plan_id: "unlimited",
      status: "active",
      subscription_ref: null,
      catalog_version_id: null,
      current_period_start: null,
      current_period_end: null,
      cancel_at_period_end: 0,
      payment_status: "current",
      grace_until: null,
      refunded_cents: 0,
    });

    // The replaced provider period's allowance is closed with it; comp and
    // top-up lots stay spendable and every ledger row stays readable.
    const lots = db.raw
      .prepare("SELECT id, remaining_micros FROM billing_credit_lots ORDER BY id")
      .all() as Array<{ id: string; remaining_micros: number }>;
    expect(lots).toEqual([
      { id: "comp:kept", remaining_micros: 400_000 },
      { id: "subscription:sub-1", remaining_micros: 0 },
      { id: "topup:kept", remaining_micros: 300_000 },
    ]);
    const expireEntry = db.raw
      .prepare("SELECT kind, amount_micros FROM billing_credit_entries WHERE lot_id = 'subscription:sub-1'")
      .get() as { kind: string; amount_micros: number } | null;
    expect(expireEntry).toEqual({ kind: "expire", amount_micros: -900_000 });
  });
});
