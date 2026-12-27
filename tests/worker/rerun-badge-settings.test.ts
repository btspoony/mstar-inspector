import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import type { Env } from "../../src/worker/env";
import {
  readWorkspaceRerunBadgeSettings,
  setWorkspaceRerunBadgeSettings,
} from "../../src/store/workspace-rerun-badge";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "rerun", "badge", "session", "32-bytes!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function seed(db: TestD1, sql: string, ...params: Array<string | number | null>): void {
  db.raw.prepare(sql).run(...params);
}

function seedUser(db: TestD1, login: string): void {
  seed(
    db,
    "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, ?, 'member', ?, NULL)",
    crypto.randomUUID(),
    login,
    new Date().toISOString(),
  );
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
  login: string,
  role: "owner" | "admin" | "member",
): void {
  const user = db.raw
    .prepare("SELECT id FROM users WHERE github_login = ? COLLATE NOCASE")
    .get(login) as { id: string };
  seed(
    db,
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    workspaceId,
    user.id,
    role,
    new Date().toISOString(),
  );
}

function fixture(): TestD1 {
  const db = createMigratedTestD1();
  for (const login of ["owner-user", "admin-user", "member-user"]) seedUser(db, login);
  seedUser(db, "outsider-user");
  seedWorkspace(db, "ws-acme", "acme");
  seedMembership(db, "ws-acme", "owner-user", "owner");
  seedMembership(db, "ws-acme", "admin-user", "admin");
  seedMembership(db, "ws-acme", "member-user", "member");
  return db;
}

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

async function request(
  db: TestD1,
  method: "GET" | "PUT",
  path: string,
  login: string | null,
  body?: string,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(
    new Request(`https://worker.local${path}`, { method, headers, body }),
    envFor(db),
  );
}

const badgePath = (ref: string) => `/dashboard/${ref}/api/settings/rerun-badge`;

describe("workspace rerun-badge settings routes", () => {
  test("absent row reads the false default for owners and admins", async () => {
    const db = fixture();
    for (const login of ["owner-user", "admin-user"]) {
      const res = await request(db, "GET", badgePath("acme"), login);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ suppressPublicRepoBadge: false });
    }
  });

  test("PUT round-trips and records the acting member", async () => {
    const db = fixture();
    const saved = await request(
      db,
      "PUT",
      badgePath("acme"),
      "owner-user",
      JSON.stringify({ suppressPublicRepoBadge: true }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ suppressPublicRepoBadge: true });

    const readBack = await request(db, "GET", badgePath("acme"), "admin-user");
    expect(readBack.status).toBe(200);
    expect(await readBack.json()).toEqual({ suppressPublicRepoBadge: true });

    const row = db.raw
      .query("SELECT suppress_public_repo_badge, updated_by, updated_at FROM workspace_rerun_badge_settings WHERE workspace_id = 'ws-acme'")
      .get() as { suppress_public_repo_badge: number; updated_by: string; updated_at: string };
    expect(row.suppress_public_repo_badge).toBe(1);
    expect(row.updated_by).toBe("owner-user");
    expect(Number.isNaN(Date.parse(row.updated_at))).toBe(false);

    const disabled = await request(
      db,
      "PUT",
      badgePath("acme"),
      "admin-user",
      JSON.stringify({ suppressPublicRepoBadge: false }),
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ suppressPublicRepoBadge: false });
    expect(
      await (await request(db, "GET", badgePath("acme"), "owner-user")).json(),
    ).toEqual({ suppressPublicRepoBadge: false });
  });

  test("invalid bodies answer 400 without writing", async () => {
    const db = fixture();
    for (const body of [
      "{not-json",
      JSON.stringify({}),
      JSON.stringify({ suppressPublicRepoBadge: "true" }),
      JSON.stringify({ suppressPublicRepoBadge: 1 }),
      JSON.stringify({ suppressPublicRepoBadge: null }),
      JSON.stringify(["suppressPublicRepoBadge"]),
    ]) {
      const res = await request(db, "PUT", badgePath("acme"), "owner-user", body);
      expect(res.status, body).toBe(400);
    }
    expect(await readWorkspaceRerunBadgeSettings(db, "ws-acme")).toEqual({
      suppressPublicRepoBadge: false,
    });
    const count = db.raw
      .query("SELECT COUNT(*) AS n FROM workspace_rerun_badge_settings")
      .get() as { n: number };
    expect(count.n).toBe(0);
  });

  test("member is forbidden, unauthenticated redirects, outsider and unknown workspace are 404", async () => {
    const db = fixture();
    for (const res of [
      await request(db, "GET", badgePath("acme"), "member-user"),
      await request(
        db,
        "PUT",
        badgePath("acme"),
        "member-user",
        JSON.stringify({ suppressPublicRepoBadge: true }),
      ),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }

    for (const res of [
      await request(db, "GET", badgePath("acme"), null),
      await request(
        db,
        "PUT",
        badgePath("acme"),
        null,
        JSON.stringify({ suppressPublicRepoBadge: true }),
      ),
    ]) {
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/dashboard/login");
    }

    expect((await request(db, "GET", badgePath("acme"), "outsider-user")).status).toBe(404);
    expect((await request(db, "GET", badgePath("ws-missing"), "owner-user")).status).toBe(404);
  });

  test("the store refuses a retired workspace and keeps the absent default", async () => {
    const db = fixture();
    seed(db, "UPDATE workspaces SET deleted_at = ? WHERE id = 'ws-acme'", new Date().toISOString());
    expect(
      await setWorkspaceRerunBadgeSettings(db, {
        workspaceId: "ws-acme",
        suppressPublicRepoBadge: true,
        updatedBy: "owner-user",
        updatedAt: new Date().toISOString(),
      }),
    ).toBeNull();
    expect(await readWorkspaceRerunBadgeSettings(db, "ws-acme")).toEqual({
      suppressPublicRepoBadge: false,
    });
    const count = db.raw
      .query("SELECT COUNT(*) AS n FROM workspace_rerun_badge_settings")
      .get() as { n: number };
    expect(count.n).toBe(0);
  });
});
