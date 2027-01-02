import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import * as mcpOAuthStore from "../../src/store/mcp-oauth";
import {
  createMcpOAuthAuthRequest,
  issueMcpOAuthCode,
  registerMcpOAuthClient,
  touchMcpOAuthClient,
  type McpOAuthClient,
} from "../../src/store/mcp-oauth";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = "test-mcp-ratelimit-session-32b!";
const MASTER_KEY = Buffer.alloc(32, 17).toString("base64");
const ORIGIN = "https://worker.local";
const REDIRECT_URI = "http://127.0.0.1:8080/cb";
const CODE_CHALLENGE = "c".repeat(43);
const MAX_ATTEMPTS = 500;

function memoryKv(): Env["IDEMPOTENCY_KV"] {
  const store = new Map<string, string>();
  return {
    get: async (key: string, type?: string) => {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    put: async (key: string, value: unknown) => {
      store.set(key, typeof value === "string" ? value : String(value));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as Env["IDEMPOTENCY_KV"];
}

function envFor(db: TestD1, kv: Env["IDEMPOTENCY_KV"] = memoryKv()): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: kv,
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    DB: db,
  } as unknown as Env);
}

function countRows(db: TestD1, table: string): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

async function registerRequest(env: Env, ip: string): Promise<Response> {
  return await worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ client_name: "Rate Limit Client", redirect_uris: [REDIRECT_URI] }),
    }),
    env,
  );
}

async function authorizeRequest(env: Env, clientId: string, ip: string): Promise<Response> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: "S256",
  });
  return await worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/authorize?${query.toString()}`, {
      headers: { "cf-connecting-ip": ip },
    }),
    env,
  );
}

async function registerClientAt(db: TestD1, name: string, now: string): Promise<McpOAuthClient> {
  const outcome = await registerMcpOAuthClient(db, {
    clientName: name,
    redirectUris: [REDIRECT_URI],
    now,
  });
  if (outcome.kind !== "ok") throw new Error(outcome.error);
  return outcome.client;
}

describe("MCP OAuth per-IP rate limit", () => {
  test("register returns 429 with Retry-After before a D1 write once the window is exhausted", async () => {
    const db = createMigratedTestD1();
    const env = envFor(db);
    const ip = "203.0.113.10";
    let limited: Response | undefined;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const before = countRows(db, "mcp_oauth_clients");
      const res = await registerRequest(env, ip);
      if (res.status === 429) {
        expect(countRows(db, "mcp_oauth_clients")).toBe(before);
        limited = res;
        break;
      }
      expect(res.status).toBe(201);
      expect(countRows(db, "mcp_oauth_clients")).toBe(before + 1);
    }

    expect(limited, "register never returned 429 within the attempt budget").toBeDefined();
    const retryAfter = limited!.headers.get("retry-after");
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThan(0);

    const before = countRows(db, "mcp_oauth_clients");
    const again = await registerRequest(env, ip);
    expect(again.status).toBe(429);
    expect(countRows(db, "mcp_oauth_clients")).toBe(before);
  });

  test("authorize GET returns 429 with Retry-After before a D1 write once the window is exhausted", async () => {
    const db = createMigratedTestD1();
    const env = envFor(db);
    const client = await registerClientAt(db, "Rate Limit Client", new Date().toISOString());
    const ip = "203.0.113.11";
    let limited: Response | undefined;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const before = countRows(db, "mcp_oauth_auth_requests");
      const res = await authorizeRequest(env, client.clientId, ip);
      if (res.status === 429) {
        expect(countRows(db, "mcp_oauth_auth_requests")).toBe(before);
        limited = res;
        break;
      }
      expect(res.status).toBe(302);
      expect(countRows(db, "mcp_oauth_auth_requests")).toBe(before + 1);
    }

    expect(limited, "authorize GET never returned 429 within the attempt budget").toBeDefined();
    const retryAfter = limited!.headers.get("retry-after");
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThan(0);

    const before = countRows(db, "mcp_oauth_auth_requests");
    const again = await authorizeRequest(env, client.clientId, ip);
    expect(again.status).toBe(429);
    expect(countRows(db, "mcp_oauth_auth_requests")).toBe(before);
  });
});

describe("stale unused MCP OAuth client prune", () => {
  test("deletes stale never-used clients without active grants and keeps active or recently used rows", async () => {
    const prune = (mcpOAuthStore as Record<string, unknown>).pruneStaleMcpOAuthClients;
    if (typeof prune !== "function") {
      expect(typeof prune).toBe("function");
      return;
    }

    const db = createMigratedTestD1();
    const now = new Date().toISOString();
    const stale = "2020-01-01T00:00:00.000Z";
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
      )
      .run("ws-prune", "ws-prune", "Prune Workspace", now);

    const staleUnused = await registerClientAt(db, "stale-unused", stale);
    const staleUsed = await registerClientAt(db, "stale-used", stale);
    await touchMcpOAuthClient(db, { clientId: staleUsed.clientId, now });
    const freshUnused = await registerClientAt(db, "fresh-unused", now);

    const staleActiveRequest = await registerClientAt(db, "stale-active-request", stale);
    await createMcpOAuthAuthRequest(db, {
      clientId: staleActiveRequest.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CODE_CHALLENGE,
      scope: "mcp:read",
      now,
    });

    const staleActiveCode = await registerClientAt(db, "stale-active-code", stale);
    await issueMcpOAuthCode(db, {
      clientId: staleActiveCode.clientId,
      workspaceId: "ws-prune",
      actor: "owner-user",
      redirectUri: REDIRECT_URI,
      codeChallenge: CODE_CHALLENGE,
      scope: "mcp:read",
      now,
    });

    const staleExpiredRequest = await registerClientAt(db, "stale-expired-request", stale);
    await createMcpOAuthAuthRequest(db, {
      clientId: staleExpiredRequest.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CODE_CHALLENGE,
      scope: "mcp:read",
      now: stale,
    });

    const deleted = await (prune as (db: TestD1) => Promise<number>)(db);
    expect(deleted).toBe(2);

    const remaining = (
      db.raw.query("SELECT client_id FROM mcp_oauth_clients ORDER BY client_id").all() as Array<{
        client_id: string;
      }>
    )
      .map((row) => row.client_id)
      .sort();
    expect(remaining).toEqual(
      [
        freshUnused.clientId,
        staleUsed.clientId,
        staleActiveRequest.clientId,
        staleActiveCode.clientId,
      ].sort(),
    );
    expect(remaining).not.toContain(staleUnused.clientId);
    expect(remaining).not.toContain(staleExpiredRequest.clientId);
  });
});
