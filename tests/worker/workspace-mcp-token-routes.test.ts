import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { mintWorkspaceMcpToken } from "../../src/store/workspace-mcp-tokens";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = ["test", "mcp", "token", "routes", "session", "32b!"].join("-");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    DB: db,
    ...overrides,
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

function fixture() {
  const db = createMigratedTestD1();
  const owner = seedUser(db, "owner-user");
  const admin = seedUser(db, "admin-user");
  const member = seedUser(db, "member-user");
  seedUser(db, "outsider-user");
  seedWorkspace(db, "ws-acme", "acme");
  seedWorkspace(db, "ws-other", "other");
  seedMembership(db, "ws-acme", owner, "owner");
  seedMembership(db, "ws-acme", admin, "admin");
  seedMembership(db, "ws-acme", member, "member");
  const otherOwner = seedUser(db, "other-owner");
  seedMembership(db, "ws-other", otherOwner, "owner");
  return { db };
}

async function cookieFor(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

async function listTokens(
  db: TestD1,
  ref: string,
  login: string | null,
  env: Env = envFor(db),
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = await cookieFor(login);
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/mcp-tokens`, {
      method: "GET",
      headers,
    }),
    env,
  );
}

async function createToken(
  db: TestD1,
  ref: string,
  login: string | null,
  body: string,
  env: Env = envFor(db),
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (login !== null) headers.Cookie = await cookieFor(login);
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/mcp-tokens`, {
      method: "POST",
      headers,
      body,
    }),
    env,
  );
}

async function revokeToken(
  db: TestD1,
  ref: string,
  login: string | null,
  id: string,
  env: Env = envFor(db),
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (login !== null) headers.Cookie = await cookieFor(login);
  return worker.fetch(
    new Request(`https://worker.local/dashboard/${ref}/api/settings/mcp-tokens/${id}`, {
      method: "DELETE",
      headers,
    }),
    env,
  );
}

function seedSubscription(db: TestD1, workspaceId: string, planId: string): void {
  seed(
    db,
    `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
     VALUES (?, ?, 'active', '2026-10-24T00:00:00.000Z', '2026-10-24T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
    workspaceId,
    planId,
  );
}

async function seedLegacyToken(
  db: TestD1,
  workspaceId: string,
  label: string,
): Promise<{ id: string; secret: string }> {
  const minted = await mintWorkspaceMcpToken(db, {
    workspaceId,
    label,
    createdBy: "owner-user",
    now: new Date().toISOString(),
    masterKey: TEST_ENCRYPTION_KEY,
  });
  if (minted.kind !== "ok") throw new Error(`mint failed: ${minted.kind}`);
  return { id: minted.token.id, secret: minted.secret };
}

function rowScopesJson(db: TestD1, id: string): string | null {
  const row: unknown = db.raw
    .query("SELECT scopes_json FROM workspace_mcp_tokens WHERE id = ?")
    .get(id);
  if (row === null || typeof row !== "object" || !("scopes_json" in row)) return null;
  return typeof row.scopes_json === "string" ? row.scopes_json : null;
}

function scopesOfToken(token: Record<string, unknown>): string[] {
  if (Array.isArray(token.scopes)) {
    return token.scopes.filter((value): value is string => typeof value === "string");
  }
  if (typeof token.scopesJson === "string") {
    const parsed: unknown = JSON.parse(token.scopesJson);
    if (Array.isArray(parsed)) {
      return parsed.filter((value): value is string => typeof value === "string");
    }
  }
  return [];
}

async function mcpPing(db: TestD1, secret: string): Promise<Response> {
  return worker.fetch(
    new Request("https://worker.local/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
    envFor(db),
  );
}

describe("workspace settings MCP token routes", () => {
  test("owner and admin list and mint metadata-only tokens; secret is shown once", async () => {
    const { db } = fixture();

    const initial = await listTokens(db, "acme", "owner-user");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ tokens: [], mcp_allowed: true, plan_id: "unlimited" });

    const created = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "  local-dev  " }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      token: Record<string, unknown>;
      secret: string;
    };
    expect(typeof createdBody.secret).toBe("string");
    expect(createdBody.secret.length).toBeGreaterThan(0);
    expect(createdBody.token.label).toBe("local-dev");
    expect(createdBody.token.revokedAt).toBeNull();
    expect(createdBody.token).not.toHaveProperty("secret_enc");
    expect(createdBody.token).not.toHaveProperty("token_hash");
    expect(createdBody.token).not.toHaveProperty("secret");

    const listed = await listTokens(db, "acme", "admin-user");
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { tokens: Array<Record<string, unknown>> };
    expect(listedBody.tokens).toHaveLength(1);
    expect(listedBody.tokens[0]).toMatchObject({
      id: createdBody.token.id,
      label: "local-dev",
      createdBy: "owner-user",
      revokedAt: null,
    });
    for (const token of listedBody.tokens) {
      expect(token).not.toHaveProperty("secret_enc");
      expect(token).not.toHaveProperty("token_hash");
      expect(token).not.toHaveProperty("secret");
    }
    expect(JSON.stringify(listedBody)).not.toContain(createdBody.secret);
  });

  test("member is forbidden, unauthenticated redirects to login, unknown workspace is 404", async () => {
    const { db } = fixture();

    for (const res of [
      await listTokens(db, "acme", "member-user"),
      await createToken(db, "acme", "member-user", JSON.stringify({ label: "x" })),
      await revokeToken(db, "acme", "member-user", crypto.randomUUID()),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }

    const anonList = await listTokens(db, "acme", null);
    expect(anonList.status).toBe(302);
    expect(anonList.headers.get("location")).toBe("/dashboard/login");

    const anonCreate = await createToken(db, "acme", null, JSON.stringify({ label: "x" }));
    expect(anonCreate.status).toBe(302);
    expect(anonCreate.headers.get("location")).toBe("/dashboard/login");

    expect((await listTokens(db, "ws-missing", "owner-user")).status).toBe(404);
    expect(
      (await createToken(db, "ws-missing", "owner-user", JSON.stringify({ label: "x" }))).status,
    ).toBe(404);
  });

  test("invalid JSON, invalid labels and invalid token ids return 400", async () => {
    const { db } = fixture();

    for (const body of [
      "{not-json",
      JSON.stringify({}),
      JSON.stringify({ label: "" }),
      JSON.stringify({ label: "   " }),
      JSON.stringify({ label: "x".repeat(65) }),
      JSON.stringify({ label: 42 }),
    ]) {
      const res = await createToken(db, "acme", "owner-user", body);
      expect(res.status, body).toBe(400);
    }

    expect((await revokeToken(db, "acme", "owner-user", "not-a-uuid")).status).toBe(400);

    const listed = await listTokens(db, "acme", "owner-user");
    expect(await listed.json()).toEqual({ tokens: [], mcp_allowed: true, plan_id: "unlimited" });
  });

  test("the 11th active token returns 409 mcp_token_limit_reached", async () => {
    const { db } = fixture();
    for (let index = 0; index < 10; index += 1) {
      const res = await createToken(
        db,
        "acme",
        "owner-user",
        JSON.stringify({ label: `token-${index}` }),
      );
      expect(res.status).toBe(201);
    }
    const eleventh = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "token-10" }),
    );
    expect(eleventh.status).toBe(409);
    expect(await eleventh.json()).toEqual({ error: "mcp_token_limit_reached" });
  });

  test("revoke is immediate at /mcp and scoped to the workspace", async () => {
    const { db } = fixture();
    const created = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "revoke-me" }),
    );
    expect(created.status).toBe(201);
    const { token, secret } = (await created.json()) as {
      token: { id: string };
      secret: string;
    };

    const before = await mcpPing(db, secret);
    expect(before.status).toBe(200);

    const otherToken = await createToken(
      db,
      "other",
      "other-owner",
      JSON.stringify({ label: "foreign" }),
    );
    expect(otherToken.status).toBe(201);
    const foreign = (await otherToken.json()) as { token: { id: string } };

    const crossRevoke = await revokeToken(db, "acme", "owner-user", foreign.token.id);
    expect(crossRevoke.status).toBe(404);
    expect(await crossRevoke.json()).toEqual({ error: "mcp_token_not_found" });

    const missingRevoke = await revokeToken(db, "acme", "owner-user", crypto.randomUUID());
    expect(missingRevoke.status).toBe(404);

    const revoked = await revokeToken(db, "acme", "owner-user", token.id);
    expect(revoked.status).toBe(200);
    const revokedBody = (await revoked.json()) as { token: Record<string, unknown> };
    expect(revokedBody.token.id).toBe(token.id);
    expect(typeof revokedBody.token.revokedAt).toBe("string");
    expect(revokedBody.token.revokedBy).toBe("owner-user");

    const after = await mcpPing(db, secret);
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://worker.local/.well-known/oauth-protected-resource/mcp"',
    );

    const revokeAgain = await revokeToken(db, "acme", "owner-user", token.id);
    expect(revokeAgain.status).toBe(404);
  });

  test("minting without a master key returns 503 mcp_unconfigured", async () => {
    const { db } = fixture();
    const env = envFor(db, { DASHBOARD_ENCRYPTION_KEY: undefined });
    const res = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "no-key" }),
      env,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "mcp_unconfigured" });

    const listed = await listTokens(db, "acme", "owner-user", env);
    expect(await listed.json()).toEqual({ tokens: [], mcp_allowed: true, plan_id: "unlimited" });
  });

  test("saas free GET reports mcp_allowed false and still lists a legacy token", async () => {
    const { db } = fixture();
    const saas = envFor(db, { DEPLOYMENT_MODE: "saas" });

    const empty = await listTokens(db, "acme", "owner-user", saas);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ tokens: [], mcp_allowed: false, plan_id: "free" });

    const legacy = await seedLegacyToken(db, "ws-acme", "legacy");
    const listed = await listTokens(db, "acme", "owner-user", saas);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      tokens: Array<Record<string, unknown>>;
      mcp_allowed: boolean;
      plan_id: string;
    };
    expect(body.mcp_allowed).toBe(false);
    expect(body.plan_id).toBe("free");
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0]).toMatchObject({ id: legacy.id, label: "legacy", revokedAt: null });
  });

  test("saas free POST is refused with mcp_requires_pro and mints no row", async () => {
    const { db } = fixture();
    const saas = envFor(db, { DEPLOYMENT_MODE: "saas" });
    const countRows = (): number => {
      const row = db.raw.prepare("SELECT COUNT(*) AS count FROM workspace_mcp_tokens").get();
      if (row === null || typeof row !== "object" || !("count" in row) || typeof row.count !== "number") {
        throw new Error("unexpected count row");
      }
      return row.count;
    };

    expect(countRows()).toBe(0);
    const res = await createToken(db, "acme", "owner-user", JSON.stringify({ label: "x" }), saas);
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "mcp_requires_pro" });
    expect(body).not.toHaveProperty("secret");
    expect(countRows()).toBe(0);
  });

  test("saas free DELETE still revokes a legacy token", async () => {
    const { db } = fixture();
    const saas = envFor(db, { DEPLOYMENT_MODE: "saas" });
    const legacy = await seedLegacyToken(db, "ws-acme", "legacy");

    const res = await revokeToken(db, "acme", "owner-user", legacy.id, saas);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: Record<string, unknown> };
    expect(body.token.id).toBe(legacy.id);
    expect(typeof body.token.revokedAt).toBe("string");
    const row = db.raw
      .query("SELECT revoked_at FROM workspace_mcp_tokens WHERE id = ?")
      .get(legacy.id);
    expect(row !== null && typeof row === "object" && "revoked_at" in row ? row.revoked_at : null).not.toBeNull();
  });

  test("saas pro POST mints a token and GET reports mcp_allowed true", async () => {
    const { db } = fixture();
    seedSubscription(db, "ws-acme", "pro");
    const saas = envFor(db, { DEPLOYMENT_MODE: "saas" });

    const created = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "pro-token" }),
      saas,
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      token: Record<string, unknown>;
      secret: string;
    };
    expect(typeof createdBody.secret).toBe("string");
    expect(createdBody.secret.length).toBeGreaterThan(0);
    expect(createdBody.token.label).toBe("pro-token");

    const listed = await listTokens(db, "acme", "owner-user", saas);
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      tokens: Array<Record<string, unknown>>;
      mcp_allowed: boolean;
      plan_id: string;
    };
    expect(listedBody.mcp_allowed).toBe(true);
    expect(listedBody.plan_id).toBe("pro");
    expect(listedBody.tokens).toHaveLength(1);
    expect(listedBody.tokens[0]?.id).toBe(createdBody.token.id);
  });

  test("saas unlimited GET reports mcp_allowed true", async () => {
    const { db } = fixture();
    seedSubscription(db, "ws-acme", "unlimited");
    const saas = envFor(db, { DEPLOYMENT_MODE: "saas" });

    const listed = await listTokens(db, "acme", "owner-user", saas);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ tokens: [], mcp_allowed: true, plan_id: "unlimited" });
  });

  test("create accepts validated scopes and defaults to read-only mcp:read", async () => {
    const { db } = fixture();

    const created = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "writer", scopes: ["mcp:read", "mcp:write"] }),
    );
    expect(created.status).toBe(201);
    const createdBody: unknown = await created.json();
    if (createdBody === null || typeof createdBody !== "object" || !("token" in createdBody) || typeof createdBody.token !== "object" || createdBody.token === null) {
      throw new Error("unexpected create response");
    }
    const createdToken = createdBody.token as Record<string, unknown>;
    expect(scopesOfToken(createdToken).sort()).toEqual(["mcp:read", "mcp:write"]);
    const createdId = createdToken.id;
    if (typeof createdId !== "string") throw new Error("missing token id");
    expect(rowScopesJson(db, createdId)).toBe(JSON.stringify(["mcp:read", "mcp:write"]));

    const defaulted = await createToken(
      db,
      "acme",
      "owner-user",
      JSON.stringify({ label: "reader" }),
    );
    expect(defaulted.status).toBe(201);
    const defaultedBody: unknown = await defaulted.json();
    if (defaultedBody === null || typeof defaultedBody !== "object" || !("token" in defaultedBody) || typeof defaultedBody.token !== "object" || defaultedBody.token === null) {
      throw new Error("unexpected default create response");
    }
    const defaultedToken = defaultedBody.token as Record<string, unknown>;
    expect(scopesOfToken(defaultedToken)).toEqual(["mcp:read"]);
    const defaultedId = defaultedToken.id;
    if (typeof defaultedId !== "string") throw new Error("missing default token id");
    expect(rowScopesJson(db, defaultedId)).toBe(JSON.stringify(["mcp:read"]));

    const listed = await listTokens(db, "acme", "owner-user");
    expect(listed.status).toBe(200);
    const listedBody: unknown = await listed.json();
    if (listedBody === null || typeof listedBody !== "object" || !("tokens" in listedBody) || !Array.isArray(listedBody.tokens)) {
      throw new Error("unexpected list response");
    }
    const byId = new Map<string, string[]>();
    for (const token of listedBody.tokens) {
      if (token === null || typeof token !== "object" || !("id" in token) || typeof token.id !== "string") {
        throw new Error("unexpected listed token");
      }
      byId.set(token.id, scopesOfToken(token as Record<string, unknown>).sort());
    }
    expect(byId.get(createdId)).toEqual(["mcp:read", "mcp:write"]);
    expect(byId.get(defaultedId)).toEqual(["mcp:read"]);
  });

  test("create rejects invalid scopes with 400 and mints no row", async () => {
    const { db } = fixture();
    const bodies = [
      { label: "bad-scope", scopes: ["mcp:admin"] },
      { label: "legacy-scope", scopes: ["read"] },
      { label: "wildcard", scopes: ["mcp:read", "*"] },
      { label: "non-string", scopes: [42] },
      { label: "not-array", scopes: "mcp:write" },
      { label: "duplicate-garbage", scopes: ["mcp:write", "write"] },
    ];
    for (const body of bodies) {
      const res = await createToken(db, "acme", "owner-user", JSON.stringify(body));
      expect(res.status, body.label).toBe(400);
    }
    const listed = await listTokens(db, "acme", "owner-user");
    expect(await listed.json()).toEqual({ tokens: [], mcp_allowed: true, plan_id: "unlimited" });
  });
});
