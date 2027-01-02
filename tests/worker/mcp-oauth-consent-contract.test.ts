import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  SESSION_COOKIE,
  base64urlEncode,
  createSessionValue,
} from "../../src/dashboard/session";
import {
  registerMcpOAuthClient,
  type McpOAuthClient,
} from "../../src/store/mcp-oauth";
import { listWorkspaceMcpTokens } from "../../src/store/workspace-mcp-tokens";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = "test-mcp-consent-session-secret-32b!";
const MASTER_KEY = Buffer.alloc(32, 13).toString("base64");
const ORIGIN = "https://worker.local";
const OWNER = "owner-user";
const WORKSPACE = "ws-pro";
const REDIRECT_URI = "http://127.0.0.1:8080/cb";
const CODE_VERIFIER = "verifier-value-abcdefghijklmnopqrstuvwxyz0123456789-._~";
const csrfCookieName = (reqId: string) => `__Host-mstar-mcp-oauth-csrf-${reqId}`;

function envFor(db: TestD1): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    DB: db,
  } as unknown as Env);
}

function fixture(): { db: TestD1; env: Env } {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, '2026-10-01T00:00:00.000Z', NULL)",
    )
    .run(WORKSPACE, "pro-ws", "Pro Workspace");
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES (?, 'pro', 'active', '2026-10-24T00:00:00.000Z', '2026-10-24T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
    )
    .run(WORKSPACE);
  seedWorkspaceMember(db, WORKSPACE, OWNER, "owner");
  return { db, env: envFor(db) };
}

async function registerClient(db: TestD1): Promise<McpOAuthClient> {
  const outcome = await registerMcpOAuthClient(db, {
    clientName: "IDE Client",
    redirectUris: [REDIRECT_URI],
  });
  if (outcome.kind !== "ok") throw new Error(outcome.error);
  return outcome.client;
}

async function sessionCookie(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64urlEncode(new Uint8Array(digest));
}

async function startAuthRequest(
  env: Env,
  client: McpOAuthClient,
  params: Record<string, string> = {},
): Promise<string> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: await challengeFor(CODE_VERIFIER),
    code_challenge_method: "S256",
    ...params,
  });
  const res = await worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/authorize?${query.toString()}`),
    env,
  );
  expect(res.status).toBe(302);
  const returnTo = new URL(res.headers.get("location")!, ORIGIN).searchParams.get("return_to")!;
  return new URL(returnTo, ORIGIN).searchParams.get("req")!;
}

async function loadPicker(
  env: Env,
  reqId: string,
  login: string,
): Promise<{ csrf: string; html: string }> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(reqId)}`, {
      headers: { Cookie: await sessionCookie(login) },
    }),
    env,
  );
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie")!;
  const cookieName = csrfCookieName(reqId);
  expect(setCookie.startsWith(`${cookieName}=`)).toBe(true);
  const csrf = setCookie.slice(cookieName.length + 1).split(";")[0]!;
  return { csrf, html: await res.text() };
}

async function approve(
  env: Env,
  reqId: string,
  login: string,
  csrf: string,
): Promise<string> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        Cookie: `${await sessionCookie(login)}; ${csrfCookieName(reqId)}=${csrf}`,
      },
      body: new URLSearchParams({
        req: reqId,
        csrf,
        decision: "approve",
        workspace_id: WORKSPACE,
      }).toString(),
    }),
    env,
  );
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!).searchParams.get("code")!;
}

async function exchangeToken(env: Env, code: string, clientId: string): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_verifier: CODE_VERIFIER,
      }).toString(),
    }),
    env,
  );
}

describe("MCP OAuth consent scope contract", () => {
  test("consent HTML discloses a requested mcp:write scope", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const reqId = await startAuthRequest(env, client, { scope: "mcp:write" });
    const { html } = await loadPicker(env, reqId, OWNER);

    expect(html).toContain("mcp:write");
  });

  test("consent HTML renders a read-only summary without mcp:write for a read request", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const reqId = await startAuthRequest(env, client, { scope: "mcp:read" });
    const { html } = await loadPicker(env, reqId, OWNER);

    expect(html).toContain("mcp:read");
    expect(html).not.toContain("mcp:write");
  });

  test("omitting scope mints only mcp:read through the consent and token flow", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const reqId = await startAuthRequest(env, client);
    const picker = await loadPicker(env, reqId, OWNER);
    expect(picker.html).toContain("mcp:read");
    expect(picker.html).not.toContain("mcp:write");

    const code = await approve(env, reqId, OWNER, picker.csrf);
    const res = await exchangeToken(env, code, client.clientId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.scope).toBe("mcp:read");

    const tokens = await listWorkspaceMcpTokens(db, WORKSPACE);
    const minted = tokens.find((entry) => entry.label === "OAuth: IDE Client");
    expect(minted).toBeDefined();
    expect(minted!.scopesJson).toBe(JSON.stringify(["mcp:read"]));
  });
});
