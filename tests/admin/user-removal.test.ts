import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createUser, getUserByLogin, isLoginRemoved, signInDashboardUser } from "../../src/dashboard/users";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "user", "removal", "session", "32-bytes!"].join("-");
const OPERATOR = "Removal-Operator";
const NOW = "2026-12-08T00:00:00.000Z";

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {}, metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }) },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    PLATFORM_OPERATORS: OPERATOR.toLowerCase(),
    DB: db,
  } as unknown as Env;
}

async function fixture(): Promise<TestD1> {
  const db = createMigratedTestD1();
  await createUser(db, { login: OPERATOR, role: "member" });
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_at)
       VALUES ('ws-1', 'ws-1', 'Workspace One', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
  return db;
}

async function removeUser(
  db: TestD1,
  login: string,
  options: { cookie?: boolean; sessionLogin?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.cookie !== false) {
    headers.Cookie = `${SESSION_COOKIE}=${await createSessionValue(
      options.sessionLogin ?? OPERATOR,
      null,
      SESSION_SECRET,
    )}`;
  }
  return worker.fetch(
    new Request(`https://worker.local/_internal_admin/api/users/${encodeURIComponent(login)}`, {
      method: "DELETE",
      headers,
    }),
    envFor(db),
  );
}

function membershipCount(db: TestD1, userId: string): number {
  const row = db.raw
    .query("SELECT COUNT(*) AS n FROM workspace_members WHERE user_id = ?")
    .get(userId) as { n: number };
  return row.n;
}

/** Seed a legacy rollback-only repo claim whose claimed_by FK names `userId`. */
function seedLegacyRepoClaim(db: TestD1, userId: string): void {
  db.raw
    .prepare(
      `INSERT INTO github_apps
         (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
          status, deleted_at, created_at, updated_at)
       VALUES ('app-legacy', 1234, 'legacy', 'enc', 'enc', 'tester', 'active', NULL, ?, ?)`,
    )
    .run(NOW, NOW);
  db.raw
    .prepare(
      `INSERT INTO installation_repo_claims
         (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
       VALUES ('app-legacy', 123, 456, 'ws-1', 'acme', 'widgets', ?, ?)`,
    )
    .run(userId, NOW);
}

function legacyRepoClaimCount(db: TestD1): number {
  const row = db.raw
    .query("SELECT COUNT(*) AS n FROM installation_repo_claims")
    .get() as { n: number };
  return row.n;
}

describe("DELETE /_internal_admin/api/users/:login", () => {
  test("an operator removal tombstones the login, drops memberships and the users row, and denies sign-in", async () => {
    const db = await fixture();
    const target = await createUser(db, { login: "Target", role: "member" });
    db.raw
      .prepare(
        "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('ws-1', ?, 'member', ?)",
      )
      .run(target.id, NOW);
    seedLegacyRepoClaim(db, target.id);
    expect(legacyRepoClaimCount(db)).toBe(1);

    const res = await removeUser(db, "target");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });

    expect(await getUserByLogin(db, "Target")).toBeNull();
    expect(membershipCount(db, target.id)).toBe(0);
    expect(await isLoginRemoved(db, "target")).toBe(true);
    const tombstone = db.raw
      .query("SELECT github_login, removed_by, removed_at FROM removed_logins WHERE github_login = 'Target'")
      .get() as { github_login: string; removed_by: string | null; removed_at: string };
    expect(tombstone.github_login).toBe("Target");
    expect(tombstone.removed_by).toBe(OPERATOR);
    expect(tombstone.removed_at.length).toBeGreaterThan(0);
    expect(await signInDashboardUser(db, "target")).toEqual({ outcome: "deny" });

    const audits = db.raw
      .query(
        "SELECT actor_login, action, target_type, target_id, detail_json FROM platform_audit_events ORDER BY rowid",
      )
      .all() as Array<{
      actor_login: string;
      action: string;
      target_type: string;
      target_id: string;
      detail_json: string;
    }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_login: OPERATOR,
      action: "user.removed",
      target_type: "user",
      target_id: target.id,
    });
    expect(JSON.parse(audits[0]!.detail_json)).toEqual({ login: "Target", role: "member" });
    // The legacy rollback-only claim row is removed before the users delete,
    // so its claimed_by FK cannot roll the whole removal batch back.
    expect(legacyRepoClaimCount(db)).toBe(0);
  });

  test("refuses a sole workspace owner with zero writes", async () => {
    const db = await fixture();
    const owner = await createUser(db, { login: "SoloOwner", role: "member" });
    db.raw
      .prepare(
        "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('ws-1', ?, 'owner', ?)",
      )
      .run(owner.id, NOW);
    seedLegacyRepoClaim(db, owner.id);

    const res = await removeUser(db, "soloowner");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "user_removal_refused" });
    expect((await getUserByLogin(db, "SoloOwner"))?.id).toBe(owner.id);
    expect(membershipCount(db, owner.id)).toBe(1);
    expect(await isLoginRemoved(db, "SoloOwner")).toBe(false);
    expect(legacyRepoClaimCount(db)).toBe(1);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
  });

  test("refuses self-removal and unknown or unauthenticated callers", async () => {
    const db = await fixture();

    const self = await removeUser(db, OPERATOR);
    expect(self.status).toBe(400);
    expect(await self.json()).toEqual({ error: "self_removal_forbidden" });
    expect((await getUserByLogin(db, OPERATOR))?.github_login).toBe(OPERATOR);

    const unknown = await removeUser(db, "ghost");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "user_not_found" });

    const unauthenticated = await removeUser(db, "ghost", { cookie: false });
    expect(unauthenticated.status).toBe(404);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get()).toEqual({ n: 0 });
  });
});
