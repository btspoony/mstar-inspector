import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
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
    expect(await initial.json()).toEqual({ tokens: [] });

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
    expect(await listed.json()).toEqual({ tokens: [] });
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
    expect(after.headers.get("www-authenticate")).toBe("Bearer");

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
    expect(await listed.json()).toEqual({ tokens: [] });
  });
});
