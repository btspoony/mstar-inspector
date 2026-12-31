import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, base64urlEncode, createSessionValue } from "../../src/dashboard/session";
import {
  getMcpOAuthAuthRequest,
  registerMcpOAuthClient,
  sha256Hex,
  type McpOAuthClient,
} from "../../src/store/mcp-oauth";
import {
  listWorkspaceMcpTokens,
  mintWorkspaceMcpToken,
  revokeWorkspaceMcpToken,
} from "../../src/store/workspace-mcp-tokens";
import { DASHBOARD_THEME_SCRIPT_SHA256 } from "../../src/dashboard/views";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { withSpaAssets } from "../helpers/spa";

const SESSION_SECRET = "test-mcp-oauth-session-secret-32b!";
const MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
const ORIGIN = "https://worker.local";
const OWNER = "owner-user";
const MEMBER = "member-user";
const FREE_ONLY = "free-only-user";
const OTHER_OWNER = "other-owner";
const PRO_WS = "ws-pro";
const FREE_WS = "ws-free";
const OTHER_WS = "ws-other";
const REDIRECT_URI = "http://127.0.0.1:8080/cb";
const CODE_CHALLENGE = "c".repeat(43);
const csrfCookieName = (reqId: string) => `__Host-mstar-mcp-oauth-csrf-${reqId}`;
const CODE_VERIFIER = "verifier-value-abcdefghijklmnopqrstuvwxyz0123456789-._~";

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return withSpaAssets({
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    DEPLOYMENT_MODE: "saas",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: MASTER_KEY,
    DB: db,
    ...overrides,
  } as unknown as Env);
}

function insertWorkspace(db: TestD1, id: string, slug: string, name: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, '2026-10-01T00:00:00.000Z', NULL)",
    )
    .run(id, slug, name);
}

function seedSubscription(db: TestD1, workspaceId: string, planId: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at, current_period_end)
       VALUES (?, ?, 'active', '2026-10-24T00:00:00.000Z', '2026-10-24T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
    )
    .run(workspaceId, planId);
}

function fixture(): { db: TestD1; env: Env } {
  const db = createMigratedTestD1();
  insertWorkspace(db, PRO_WS, "pro-ws", "Pro Workspace");
  insertWorkspace(db, FREE_WS, "free-ws", "Free Workspace");
  insertWorkspace(db, OTHER_WS, "other-ws", "Other Workspace");
  seedSubscription(db, PRO_WS, "pro");
  seedSubscription(db, FREE_WS, "free");
  seedWorkspaceMember(db, PRO_WS, OWNER, "owner");
  seedWorkspaceMember(db, FREE_WS, OWNER, "owner");
  seedWorkspaceMember(db, PRO_WS, MEMBER, "member");
  seedWorkspaceMember(db, FREE_WS, FREE_ONLY, "owner");
  seedWorkspaceMember(db, OTHER_WS, OTHER_OWNER, "owner");
  return { db, env: envFor(db) };
}

function countRows(db: TestD1, table: string): number {
  const row = db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

async function registerClient(
  db: TestD1,
  redirectUris: string[] = [REDIRECT_URI],
  clientName = "IDE Client",
): Promise<McpOAuthClient> {
  const outcome = await registerMcpOAuthClient(db, { clientName, redirectUris });
  if (outcome.kind !== "ok") throw new Error(outcome.error);
  return outcome.client;
}

function authorizeUrl(clientId: string, params: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: "S256",
    ...params,
  });
  return `${ORIGIN}/mcp/oauth/authorize?${query.toString()}`;
}

async function sessionCookie(login: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`;
}

async function startAuthRequest(
  env: Env,
  client: McpOAuthClient,
  params: Record<string, string> = {},
): Promise<{ reqId: string; location: string }> {
  const res = await worker.fetch(new Request(authorizeUrl(client.clientId, params)), env);
  expect(res.status).toBe(302);
  const location = res.headers.get("location")!;
  const returnTo = new URL(location, ORIGIN).searchParams.get("return_to")!;
  const reqId = new URL(returnTo, ORIGIN).searchParams.get("req")!;
  return { reqId, location };
}

async function loadPicker(
  env: Env,
  db: TestD1,
  reqId: string,
  login: string,
): Promise<{ csrf: string; setCookie: string; html: string }> {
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
  const row = await getMcpOAuthAuthRequest(db, reqId);
  expect(row?.csrfTokenHash).toBe(await sha256Hex(csrf));
  return { csrf, setCookie, html: await res.text() };
}

async function postAuthorize(
  env: Env,
  fields: Record<string, string>,
  cookieHeader?: string,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (cookieHeader !== undefined) headers.Cookie = cookieHeader;
  return worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/authorize`, {
      method: "POST",
      headers,
      body: new URLSearchParams(fields).toString(),
    }),
    env,
  );
}

async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64urlEncode(new Uint8Array(digest));
}

async function issueCode(
  env: Env,
  db: TestD1,
  client: McpOAuthClient,
  options: {
    login?: string;
    workspaceId?: string;
    redirectUri?: string;
    state?: string;
    scope?: string;
    codeChallenge?: string;
  } = {},
): Promise<{ code: string; state: string | null }> {
  const redirectUri = options.redirectUri ?? REDIRECT_URI;
  const codeChallenge = options.codeChallenge ?? (await challengeFor(CODE_VERIFIER));
  const params: Record<string, string> = { redirect_uri: redirectUri, code_challenge: codeChallenge };
  if (options.state !== undefined) params.state = options.state;
  if (options.scope !== undefined) params.scope = options.scope;
  const { reqId } = await startAuthRequest(env, client, params);
  const login = options.login ?? OWNER;
  const picker = await loadPicker(env, db, reqId, login);
  const res = await postAuthorize(
    env,
    {
      req: reqId,
      csrf: picker.csrf,
      decision: "approve",
      workspace_id: options.workspaceId ?? PRO_WS,
    },
    `${await sessionCookie(login)}; ${csrfCookieName(reqId)}=${picker.csrf}`,
  );
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  return { code: location.searchParams.get("code")!, state: location.searchParams.get("state") };
}

function tokenFields(
  code: string,
  clientId: string,
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const fields: Record<string, string | undefined> = {
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_verifier: CODE_VERIFIER,
    ...overrides,
  };
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function postToken(
  env: Env,
  body: Record<string, string>,
  mode: "json" | "form" = "form",
): Promise<Response> {
  const headers =
    mode === "json"
      ? { "content-type": "application/json" }
      : { "content-type": "application/x-www-form-urlencoded" };
  const payload = mode === "json" ? JSON.stringify(body) : new URLSearchParams(body).toString();
  return worker.fetch(
    new Request(`${ORIGIN}/mcp/oauth/token`, { method: "POST", headers, body: payload }),
    env,
  );
}

async function postMcpToolsList(env: Env, token: string): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
  );
}

async function expectTokenError(
  res: Response,
  status: number,
  error: string,
): Promise<Record<string, unknown>> {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("pragma")).toBe("no-cache");
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.error).toBe(error);
  return body;
}

describe("MCP OAuth discovery", () => {
  test("serves RFC 9728 protected resource metadata on both paths with request origin", async () => {
    const { env } = fixture();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await worker.fetch(new Request(`https://mcp.example.test${path}`), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({
        resource: "https://mcp.example.test/mcp",
        authorization_servers: ["https://mcp.example.test"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:read", "mcp:write"],
      });
    }
  });

  test("serves RFC 8414 authorization server metadata with request origin", async () => {
    const { env } = fixture();
    const res = await worker.fetch(
      new Request("https://as.example.test/.well-known/oauth-authorization-server"),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      issuer: "https://as.example.test",
      authorization_endpoint: "https://as.example.test/mcp/oauth/authorize",
      token_endpoint: "https://as.example.test/mcp/oauth/token",
      registration_endpoint: "https://as.example.test/mcp/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["mcp:read", "mcp:write"],
    });
  });
});

describe("MCP OAuth dynamic client registration", () => {
  test("registers a valid client with 201 and defaults the client name", async () => {
    const { db, env } = fixture();
    const register = (body: string) =>
      worker.fetch(
        new Request(`${ORIGIN}/mcp/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );

    const ok = await register(
      JSON.stringify({ client_name: "IDE Client", redirect_uris: [REDIRECT_URI, "http://localhost/cb"] }),
    );
    expect(ok.status).toBe(201);
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody.client_id).toMatch(/^mco_/);
    expect(okBody.client_name).toBe("IDE Client");
    expect(okBody.redirect_uris).toEqual([REDIRECT_URI, "http://localhost/cb"]);
    expect(okBody.token_endpoint_auth_method).toBe("none");
    expect(okBody.grant_types).toEqual(["authorization_code"]);
    expect(okBody.response_types).toEqual(["code"]);

    const defaulted = await register(JSON.stringify({ redirect_uris: [REDIRECT_URI] }));
    expect(defaulted.status).toBe(201);
    expect(((await defaulted.json()) as Record<string, unknown>).client_name).toBe("MCP Client");
    const nullName = await register(
      JSON.stringify({ client_name: null, redirect_uris: [REDIRECT_URI] }),
    );
    expect(nullName.status).toBe(201);
    expect(((await nullName.json()) as Record<string, unknown>).client_name).toBe("MCP Client");
    expect(countRows(db, "mcp_oauth_clients")).toBe(3);
  });

  test("rejects invalid client metadata with 400 invalid_client_metadata", async () => {
    const { db, env } = fixture();
    const register = (body: string) =>
      worker.fetch(
        new Request(`${ORIGIN}/mcp/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );
    const invalidBodies = [
      "{not json",
      JSON.stringify({}),
      JSON.stringify({ redirect_uris: [] }),
      JSON.stringify({
        redirect_uris: Array.from({ length: 11 }, (_, i) => `https://client.example/cb${i}`),
      }),
      JSON.stringify({ redirect_uris: [REDIRECT_URI, REDIRECT_URI] }),
      JSON.stringify({ redirect_uris: ["http://example.com/cb"] }),
      JSON.stringify({ redirect_uris: ["https://client.example/cb#frag"] }),
      JSON.stringify({ redirect_uris: [REDIRECT_URI], client_name: 123 }),
    ];
    for (const body of invalidBodies) {
      const res = await register(body);
      expect(res.status).toBe(400);
      const parsed = (await res.json()) as { error: string; error_description?: string };
      expect(parsed.error).toBe("invalid_client_metadata");
      expect(typeof parsed.error_description).toBe("string");
    }
    expect(countRows(db, "mcp_oauth_clients")).toBe(0);
  });
});

describe("MCP OAuth authorize GET", () => {
  test("validates client, redirect_uri, response_type, S256 challenge and scope before redirect", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const cookie = await sessionCookie(OWNER);
    const badUrls = [
      authorizeUrl(""),
      authorizeUrl("mco_unknown"),
      authorizeUrl(client.clientId, { redirect_uri: "http://127.0.0.1:9999/cb" }),
      authorizeUrl(client.clientId, { redirect_uri: "" }),
      authorizeUrl(client.clientId, { response_type: "token" }),
      authorizeUrl(client.clientId, { code_challenge_method: "plain" }),
      authorizeUrl(client.clientId, { code_challenge: "short" }),
      authorizeUrl(client.clientId, { code_challenge: `${"a".repeat(42)}=` }),
      authorizeUrl(client.clientId, { scope: "mcp:admin" }),
      authorizeUrl(client.clientId, { scope: "" }),
    ];
    for (const url of badUrls) {
      const res = await worker.fetch(new Request(url, { headers: { Cookie: cookie } }), env);
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("Authorization error");
    }
    expect(countRows(db, "mcp_oauth_auth_requests")).toBe(0);
  });

  test("unauthenticated request persists a 10-minute auth request and redirects to login", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const res = await worker.fetch(
      new Request(authorizeUrl(client.clientId, { state: "st-1", scope: "mcp:read" })),
      env,
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location.startsWith("/dashboard/login?return_to=")).toBe(true);
    const returnTo = new URL(location, ORIGIN).searchParams.get("return_to")!;
    expect(returnTo).toMatch(/^\/mcp\/oauth\/authorize\?req=mor_/);
    const reqId = new URL(returnTo, ORIGIN).searchParams.get("req")!;
    expect(location).toBe(
      `/dashboard/login?return_to=${encodeURIComponent(`/mcp/oauth/authorize?req=${reqId}`)}`,
    );
    const row = await getMcpOAuthAuthRequest(db, reqId);
    expect(row).not.toBeNull();
    expect(row!.clientId).toBe(client.clientId);
    expect(row!.redirectUri).toBe(REDIRECT_URI);
    expect(row!.codeChallenge).toBe(CODE_CHALLENGE);
    expect(row!.state).toBe("st-1");
    expect(row!.scope).toBe("mcp:read");
    expect(row!.csrfTokenHash).toBeNull();
    expect(row!.consumedAt).toBeNull();
    expect(Date.parse(row!.expiresAt) - Date.parse(row!.createdAt)).toBe(10 * 60 * 1000);

    const resumed = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(reqId)}`),
      env,
    );
    expect(resumed.status).toBe(302);
    expect(resumed.headers.get("location")).toBe(location);
    expect(countRows(db, "mcp_oauth_auth_requests")).toBe(1);

    const defaulted = await worker.fetch(new Request(authorizeUrl(client.clientId)), env);
    expect(defaulted.status).toBe(302);
    const returnTo2 = new URL(defaulted.headers.get("location")!, ORIGIN).searchParams.get("return_to")!;
    const reqId2 = new URL(returnTo2, ORIGIN).searchParams.get("req")!;
    expect((await getMcpOAuthAuthRequest(db, reqId2))!.scope).toBe("mcp:read mcp:write");
  });

  test("authenticated request renders CSP-safe picker with hashed CSRF cookie and Pro/Free states", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client);
    const res = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(reqId)}`, {
        headers: { Cookie: await sessionCookie(OWNER) },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain(`script-src 'self' 'sha256-${DASHBOARD_THEME_SCRIPT_SHA256}'`);
    expect(csp).not.toContain("nonce");
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toContain(`${csrfCookieName(reqId)}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=600");
    const csrf = setCookie.slice(csrfCookieName(reqId).length + 1).split(";")[0]!;
    const row = await getMcpOAuthAuthRequest(db, reqId);
    expect(row!.csrfTokenHash).toBe(await sha256Hex(csrf));

    const html = await res.text();
    expect(html).toContain('lang="en"');
    expect(html).toContain(`name="req" value="${reqId}"`);
    expect(html).toContain(`name="csrf" value="${csrf}"`);
    expect(html).toContain(`value="${PRO_WS}" checked`);
    expect(html).toContain(`value="${FREE_WS}" disabled`);
    expect(html).toContain("Pro required");
    expect(html).toContain("/dashboard/free-ws/settings?tab=plan-usage");
    expect(html).toContain('name="decision" value="approve"');
    expect(html).toContain('name="decision" value="deny"');
    expect(html).not.toContain(`value="${OTHER_WS}"`);
  });

  test("picker omits approve when only SaaS Free workspaces are manageable", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client);
    const res = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(reqId)}`, {
        headers: { Cookie: await sessionCookie(FREE_ONLY) },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`value="${FREE_WS}" disabled`);
    expect(html).toContain("Pro required");
    expect(html).toContain("/dashboard/free-ws/settings?tab=plan-usage");
    expect(html).not.toContain('name="decision" value="approve"');
    expect(html).toContain('name="decision" value="deny"');
  });

  test("localizes the picker for zh_CN via the mstar_locale cookie", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client);
    const res = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(reqId)}`, {
        headers: {
          Cookie: `${await sessionCookie(OWNER)}; mstar_locale=zh_CN`,
          "Accept-Language": "en-US,en;q=0.9",
        },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("授权远程 MCP 客户端");
    expect(html).toContain("将 ");
    expect(html).toContain(" 连接到工作区");
    expect(html).toContain("批准");
    expect(html).toContain("拒绝");
    expect(html).toContain("需要 Pro 方案");
    expect(html).toContain("升级到 Pro");
    expect(html).toContain("Pro Workspace");
    expect(html).toContain("Free Workspace");
    expect(html).toContain(`value="${PRO_WS}" checked`);
    expect(html).toContain(`value="${FREE_WS}" disabled`);
    expect(html).toContain("/dashboard/free-ws/settings?tab=plan-usage");
    expect(html).not.toContain("Authorization error");
  });

  test("escapes HTML in the OAuth client name in en and zh_CN pickers", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db, [REDIRECT_URI], '<img src=x onerror=alert(1)> & "');
    const session = await sessionCookie(OWNER);
    const cases = [
      { cookie: session, approve: "Approve", deny: "Deny" },
      { cookie: `${session}; mstar_locale=zh_CN`, approve: "批准", deny: "拒绝" },
    ];
    for (const { cookie, approve, deny } of cases) {
      const { reqId } = await startAuthRequest(env, client);
      const res = await worker.fetch(
        new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(reqId)}`, {
          headers: { Cookie: cookie },
        }),
        env,
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;");
      expect(html).not.toContain("<img src=x onerror=alert(1)>");
      expect(html).toContain(approve);
      expect(html).toContain(deny);
    }
  });

  test("localizes the error page for zh_CN via Accept-Language", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const res = await worker.fetch(
      new Request(authorizeUrl(client.clientId, { response_type: "token" }), {
        headers: {
          Cookie: await sessionCookie(OWNER),
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
      }),
      env,
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("授权错误");
    expect(html).toContain("不支持的 response_type。");
  });

  test("falls back to Accept-Language when the locale cookie is invalid", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const res = await worker.fetch(
      new Request(authorizeUrl(client.clientId, { response_type: "token" }), {
        headers: {
          Cookie: `${await sessionCookie(OWNER)}; mstar_locale=fr`,
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
      }),
      env,
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("授权错误");
    expect(html).toContain("不支持的 response_type。");
  });

  test("keeps the English error page without a locale preference", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const res = await worker.fetch(
      new Request(authorizeUrl(client.clientId, { response_type: "token" }), {
        headers: { Cookie: await sessionCookie(OWNER) },
      }),
      env,
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('lang="en"');
    expect(html).toContain("Authorization error");
    expect(html).toContain("Unsupported response_type.");
  });
});

describe("MCP OAuth authorize POST", () => {
  test("refuses missing/invalid session and CSRF failures with 403 and no state change", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client, { state: "st" });
    const picker = await loadPicker(env, db, reqId, OWNER);
    const session = await sessionCookie(OWNER);
    const csrfCookie = csrfCookieName(reqId);
    const validCookie = `${session}; ${csrfCookie}=${picker.csrf}`;
    const base = { req: reqId, csrf: picker.csrf, decision: "approve", workspace_id: PRO_WS };

    const noSession = await postAuthorize(env, base, `${csrfCookie}=${picker.csrf}`);
    expect(noSession.status).toBe(403);
    const invalidSession = await postAuthorize(
      env,
      base,
      `${SESSION_COOKIE}=bogus; ${csrfCookie}=${picker.csrf}`,
    );
    expect(invalidSession.status).toBe(403);
    const noCsrfCookie = await postAuthorize(env, base, session);
    expect(noCsrfCookie.status).toBe(403);
    const wrongCookie = await postAuthorize(env, base, `${session}; ${csrfCookie}=wrong`);
    expect(wrongCookie.status).toBe(403);
    const missingCsrf = await postAuthorize(
      env,
      { req: reqId, decision: "approve", workspace_id: PRO_WS },
      validCookie,
    );
    expect(missingCsrf.status).toBe(403);
    const wrongRowHash = await postAuthorize(
      env,
      { ...base, csrf: "other-token" },
      `${session}; ${csrfCookie}=other-token`,
    );
    expect(wrongRowHash.status).toBe(403);
    for (const res of [
      noSession,
      invalidSession,
      noCsrfCookie,
      wrongCookie,
      missingCsrf,
      wrongRowHash,
    ]) {
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("location")).toBeNull();
    }
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
    expect((await getMcpOAuthAuthRequest(db, reqId))!.consumedAt).toBeNull();
  });

  test("rejects malformed or short csrf tokens with 403 and no state change", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client, { state: "st-csrf-shape" });
    const picker = await loadPicker(env, db, reqId, OWNER);
    const session = await sessionCookie(OWNER);
    const csrfCookie = csrfCookieName(reqId);
    const malformed = [
      "short",
      "a".repeat(31),
      "a".repeat(33),
      `${"a".repeat(31)}!`,
      `${"a".repeat(31)}.`,
    ];
    for (const token of malformed) {
      db.raw
        .prepare("UPDATE mcp_oauth_auth_requests SET csrf_token_hash = ? WHERE id = ?")
        .run(await sha256Hex(token), reqId);
      const res = await postAuthorize(
        env,
        { req: reqId, csrf: token, decision: "approve", workspace_id: PRO_WS },
        `${session}; ${csrfCookie}=${token}`,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("location")).toBeNull();
    }
    db.raw
      .prepare("UPDATE mcp_oauth_auth_requests SET csrf_token_hash = ? WHERE id = ?")
      .run(await sha256Hex(picker.csrf), reqId);
    for (const badCookie of ["short", "a".repeat(33), `${"a".repeat(31)}!`]) {
      const res = await postAuthorize(
        env,
        { req: reqId, csrf: picker.csrf, decision: "approve", workspace_id: PRO_WS },
        `${session}; ${csrfCookie}=${badCookie}`,
      );
      expect(res.status).toBe(403);
    }
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
    expect((await getMcpOAuthAuthRequest(db, reqId))!.consumedAt).toBeNull();

    const ok = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "approve", workspace_id: PRO_WS },
      `${session}; ${csrfCookie}=${picker.csrf}`,
    );
    expect(ok.status).toBe(302);
  });

  test("rejects replayed, expired and unknown requests with 400", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const session = await sessionCookie(OWNER);

    const { reqId } = await startAuthRequest(env, client, { state: "st-replay" });
    const picker = await loadPicker(env, db, reqId, OWNER);
    const cookieHeader = `${session}; ${csrfCookieName(reqId)}=${picker.csrf}`;
    const deny = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "deny" },
      cookieHeader,
    );
    expect(deny.status).toBe(302);
    const replay = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "approve", workspace_id: PRO_WS },
      cookieHeader,
    );
    expect(replay.status).toBe(400);
    expect(replay.headers.get("location")).toBeNull();

    const expired = await startAuthRequest(env, client);
    const expiredPicker = await loadPicker(env, db, expired.reqId, OWNER);
    db.raw
      .prepare("UPDATE mcp_oauth_auth_requests SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), expired.reqId);
    const expiredPost = await postAuthorize(
      env,
      { req: expired.reqId, csrf: expiredPicker.csrf, decision: "deny" },
      `${session}; ${csrfCookieName(expired.reqId)}=${expiredPicker.csrf}`,
    );
    expect(expiredPost.status).toBe(400);
    const expiredGet = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/authorize?req=${encodeURIComponent(expired.reqId)}`, {
        headers: { Cookie: session },
      }),
      env,
    );
    expect(expiredGet.status).toBe(400);

    const unknown = await postAuthorize(
      env,
      { req: "mor_unknown", csrf: expiredPicker.csrf, decision: "deny" },
      `${session}; ${csrfCookieName("mor_unknown")}=${expiredPicker.csrf}`,
    );
    expect(unknown.status).toBe(400);
    const unknownGet = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/authorize?req=mor_unknown`, { headers: { Cookie: session } }),
      env,
    );
    expect(unknownGet.status).toBe(400);
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
  });

  test("deny redirects with access_denied and state, preserves query, consumes request and expires CSRF cookie", async () => {
    const { db, env } = fixture();
    const redirectUri = "http://127.0.0.1:8080/cb?existing=1";
    const client = await registerClient(db, [redirectUri]);
    const { reqId } = await startAuthRequest(env, client, {
      redirect_uri: redirectUri,
      state: "st-deny",
    });
    const picker = await loadPicker(env, db, reqId, OWNER);
    const session = await sessionCookie(OWNER);
    const res = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "deny" },
      `${session}; ${csrfCookieName(reqId)}=${picker.csrf}`,
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("http://127.0.0.1:8080/cb");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("st-deny");
    expect(location.searchParams.get("existing")).toBe("1");
    expect(location.searchParams.get("code")).toBeNull();
    expect(res.headers.get("set-cookie")).toContain(`${csrfCookieName(reqId)}=;`);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await getMcpOAuthAuthRequest(db, reqId))!.consumedAt).not.toBeNull();
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
  });

  test("approve on a Pro workspace redirects with code and state, consumes request and stores a hashed code", async () => {
    const { db, env } = fixture();
    const redirectUri = "http://127.0.0.1:8080/cb?existing=1";
    const client = await registerClient(db, [redirectUri]);
    const { reqId } = await startAuthRequest(env, client, {
      redirect_uri: redirectUri,
      state: "st-approve",
      scope: "mcp:read",
    });
    const picker = await loadPicker(env, db, reqId, OWNER);
    const session = await sessionCookie(OWNER);
    const res = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "approve", workspace_id: PRO_WS },
      `${session}; ${csrfCookieName(reqId)}=${picker.csrf}`,
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("http://127.0.0.1:8080/cb");
    const code = location.searchParams.get("code")!;
    expect(code).toMatch(/^moc_/);
    expect(location.searchParams.get("state")).toBe("st-approve");
    expect(location.searchParams.get("existing")).toBe("1");
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await getMcpOAuthAuthRequest(db, reqId))!.consumedAt).not.toBeNull();

    const rows = db.raw.query("SELECT * FROM mcp_oauth_codes").all() as Array<Record<string, unknown>>;
    expect(rows.length).toBe(1);
    const row = rows[0]!;
    expect(row.code_hash).toBe(await sha256Hex(code));
    expect(row.code_hash).not.toBe(code);
    expect(row.client_id).toBe(client.clientId);
    expect(row.workspace_id).toBe(PRO_WS);
    expect(row.actor).toBe(OWNER);
    expect(row.redirect_uri).toBe(redirectUri);
    expect(row.code_challenge).toBe(CODE_CHALLENGE);
    expect(row.scope).toBe("mcp:read");
    expect(row.used_at).toBeNull();
    expect(Date.parse(String(row.expires_at)) - Date.parse(String(row.created_at))).toBe(5 * 60 * 1000);
  });

  test("approve on a SaaS Free workspace returns 403 with no code and leaves request unconsumed", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client, { state: "st-free" });
    const picker = await loadPicker(env, db, reqId, OWNER);
    const session = await sessionCookie(OWNER);
    const res = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "approve", workspace_id: FREE_WS },
      `${session}; ${csrfCookieName(reqId)}=${picker.csrf}`,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("Remote MCP requires a Pro workspace plan.");
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
    expect((await getMcpOAuthAuthRequest(db, reqId))!.consumedAt).toBeNull();
  });

  test("approve rejects member, foreign and missing workspace ids with 403", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);

    const memberReq = await startAuthRequest(env, client);
    const memberPicker = await loadPicker(env, db, memberReq.reqId, MEMBER);
    const memberRes = await postAuthorize(
      env,
      { req: memberReq.reqId, csrf: memberPicker.csrf, decision: "approve", workspace_id: PRO_WS },
      `${await sessionCookie(MEMBER)}; ${csrfCookieName(memberReq.reqId)}=${memberPicker.csrf}`,
    );
    expect(memberRes.status).toBe(403);
    expect(memberRes.headers.get("location")).toBeNull();
    expect((await getMcpOAuthAuthRequest(db, memberReq.reqId))!.consumedAt).toBeNull();

    const ownerReq = await startAuthRequest(env, client);
    const ownerPicker = await loadPicker(env, db, ownerReq.reqId, OWNER);
    const ownerCookie = `${await sessionCookie(OWNER)}; ${csrfCookieName(ownerReq.reqId)}=${ownerPicker.csrf}`;
    const foreignRes = await postAuthorize(
      env,
      { req: ownerReq.reqId, csrf: ownerPicker.csrf, decision: "approve", workspace_id: OTHER_WS },
      ownerCookie,
    );
    expect(foreignRes.status).toBe(403);
    const missingRes = await postAuthorize(
      env,
      { req: ownerReq.reqId, csrf: ownerPicker.csrf, decision: "approve" },
      ownerCookie,
    );
    expect(missingRes.status).toBe(403);
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
    expect((await getMcpOAuthAuthRequest(db, ownerReq.reqId))!.consumedAt).toBeNull();
  });

  test("rejects missing or invalid decision with 400", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { reqId } = await startAuthRequest(env, client);
    const picker = await loadPicker(env, db, reqId, OWNER);
    const cookieHeader = `${await sessionCookie(OWNER)}; ${csrfCookieName(reqId)}=${picker.csrf}`;
    const missing = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, workspace_id: PRO_WS },
      cookieHeader,
    );
    expect(missing.status).toBe(400);
    const invalid = await postAuthorize(
      env,
      { req: reqId, csrf: picker.csrf, decision: "maybe", workspace_id: PRO_WS },
      cookieHeader,
    );
    expect(invalid.status).toBe(400);
    expect(missing.headers.get("content-type")).toContain("text/html");
    expect(invalid.headers.get("content-type")).toContain("text/html");
    expect(countRows(db, "mcp_oauth_codes")).toBe(0);
    expect((await getMcpOAuthAuthRequest(db, reqId))!.consumedAt).toBeNull();
  });

  test("concurrent picker tabs keep request-scoped CSRF cookies so each tab can submit", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const session = await sessionCookie(OWNER);

    // Both tabs open before either submits: a shared cookie would have tab A
    // reading tab B's token and failing the cookie/row comparison.
    const tabA = await startAuthRequest(env, client, { state: "st-tab-a" });
    const tabB = await startAuthRequest(env, client, { state: "st-tab-b" });
    const pickerA = await loadPicker(env, db, tabA.reqId, OWNER);
    const pickerB = await loadPicker(env, db, tabB.reqId, OWNER);
    expect(csrfCookieName(tabA.reqId)).not.toBe(csrfCookieName(tabB.reqId));
    expect(pickerA.csrf).not.toBe(pickerB.csrf);

    // The browser holds every Set-Cookie from both tabs; each POST reads only
    // the cookie named for its own authorization request.
    const jar = `${session}; ${csrfCookieName(tabA.reqId)}=${pickerA.csrf}; ${csrfCookieName(tabB.reqId)}=${pickerB.csrf}`;
    const [resA, resB] = await Promise.all([
      postAuthorize(
        env,
        { req: tabA.reqId, csrf: pickerA.csrf, decision: "approve", workspace_id: PRO_WS },
        jar,
      ),
      postAuthorize(
        env,
        { req: tabB.reqId, csrf: pickerB.csrf, decision: "approve", workspace_id: PRO_WS },
        jar,
      ),
    ]);
    expect(resA.status).toBe(302);
    expect(resB.status).toBe(302);
    const locationA = new URL(resA.headers.get("location")!);
    const locationB = new URL(resB.headers.get("location")!);
    expect(locationA.searchParams.get("code")).toMatch(/^moc_/);
    expect(locationB.searchParams.get("code")).toMatch(/^moc_/);
    expect(locationA.searchParams.get("state")).toBe("st-tab-a");
    expect(locationB.searchParams.get("state")).toBe("st-tab-b");

    // A form token paired with another request's cookie is still refused.
    const tabC = await startAuthRequest(env, client, { state: "st-tab-c" });
    const pickerC = await loadPicker(env, db, tabC.reqId, OWNER);
    const crossTab = await postAuthorize(
      env,
      { req: tabC.reqId, csrf: pickerC.csrf, decision: "deny" },
      `${session}; ${csrfCookieName(tabA.reqId)}=${pickerA.csrf}`,
    );
    expect(crossTab.status).toBe(403);
    expect((await getMcpOAuthAuthRequest(db, tabC.reqId))!.consumedAt).toBeNull();
  });
});

describe("MCP OAuth token exchange", () => {
  test("full flow: authorize GET -> approve POST -> token -> /mcp tools/list -> listed -> revoked", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db, [REDIRECT_URI], "IDE Client");
    const challenge = await challengeFor(CODE_VERIFIER);
    const session = await sessionCookie(OWNER);

    const authorizeRes = await worker.fetch(
      new Request(
        authorizeUrl(client.clientId, {
          code_challenge: challenge,
          state: "st-flow",
          scope: "mcp:read mcp:write",
        }),
        { headers: { Cookie: session } },
      ),
      env,
    );
    expect(authorizeRes.status).toBe(200);
    const html = await authorizeRes.text();
    const reqId = /name="req" value="([^"]+)"/.exec(html)![1]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const cookieName = csrfCookieName(reqId);
    const csrfCookie = authorizeRes.headers
      .get("set-cookie")!
      .slice(cookieName.length + 1)
      .split(";")[0]!;
    expect(authorizeRes.headers.get("set-cookie")).toMatch(new RegExp(`^${cookieName}=`));
    expect(csrfCookie).toBe(csrf);

    const approveRes = await postAuthorize(
      env,
      { req: reqId, csrf, decision: "approve", workspace_id: PRO_WS },
      `${session}; ${cookieName}=${csrfCookie}`,
    );
    expect(approveRes.status).toBe(302);
    const location = new URL(approveRes.headers.get("location")!);
    const code = location.searchParams.get("code")!;
    expect(code).toMatch(/^moc_/);
    expect(location.searchParams.get("state")).toBe("st-flow");

    const tokenRes = await postToken(env, tokenFields(code, client.clientId), "json");
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get("cache-control")).toBe("no-store");
    expect(tokenRes.headers.get("pragma")).toBe("no-cache");
    expect(tokenRes.headers.get("content-type") ?? "").toContain("application/json");
    const tokenBody = (await tokenRes.json()) as Record<string, unknown>;
    expect(tokenBody.access_token).toMatch(/^msm_/);
    expect(tokenBody.token_type).toBe("Bearer");
    expect(tokenBody.scope).toBe("mcp:read mcp:write");
    expect(tokenBody.workspace_id).toBe(PRO_WS);
    const accessToken = tokenBody.access_token as string;

    const listRes = await postMcpToolsList(env, accessToken);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result?: { tools?: unknown[] }; error?: unknown };
    expect(listBody.error).toBeUndefined();
    expect(Array.isArray(listBody.result?.tools)).toBe(true);
    expect(listBody.result!.tools!.length).toBeGreaterThan(0);

    const rows = await listWorkspaceMcpTokens(db, PRO_WS);
    const row = rows.find((entry) => entry.label === "OAuth: IDE Client");
    expect(row).toBeDefined();
    expect(row!.createdBy).toBe(OWNER);
    expect(row!.revokedAt).toBeNull();
    expect(row!.scopesJson).toBe(JSON.stringify(["mcp:read", "mcp:write"]));

    const revoked = await revokeWorkspaceMcpToken(db, {
      workspaceId: PRO_WS,
      id: row!.id,
      revokedBy: OWNER,
      now: new Date().toISOString(),
    });
    expect(revoked.kind).toBe("ok");

    const afterRevoke = await postMcpToolsList(env, accessToken);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  test("accepts form-urlencoded bodies and returns the requested scope", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client, { scope: "mcp:read" });
    const res = await postToken(env, tokenFields(code, client.clientId), "form");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.access_token).toMatch(/^msm_/);
    expect(body.token_type).toBe("Bearer");
    expect(body.scope).toBe("mcp:read");
    expect(body.workspace_id).toBe(PRO_WS);
    const rows = await listWorkspaceMcpTokens(db, PRO_WS);
    const row = rows.find((entry) => entry.label === "OAuth: IDE Client");
    expect(row).toBeDefined();
    expect(row!.scopesJson).toBe(JSON.stringify(["mcp:read"]));
  });

  test("issued OAuth scope is persisted on the minted workspace token (default and requested)", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const storedScopes = (): string[] => {
      const rows: unknown = db.raw
        .query("SELECT scopes_json FROM workspace_mcp_tokens WHERE workspace_id = ? ORDER BY rowid")
        .all(PRO_WS);
      if (!Array.isArray(rows)) throw new Error("unexpected token rows");
      return rows.map((row) => {
        if (row === null || typeof row !== "object" || !("scopes_json" in row) || typeof row.scopes_json !== "string") {
          throw new Error("unexpected token row");
        }
        return row.scopes_json;
      });
    };

    const defaultCode = await issueCode(env, db, client);
    const defaultRes = await postToken(env, tokenFields(defaultCode.code, client.clientId));
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as Record<string, unknown>;
    expect(defaultBody.scope).toBe("mcp:read mcp:write");
    expect(storedScopes()).toEqual([JSON.stringify(["mcp:read", "mcp:write"])]);

    const readCode = await issueCode(env, db, client, { scope: "mcp:read" });
    const readRes = await postToken(env, tokenFields(readCode.code, client.clientId));
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as Record<string, unknown>;
    expect(readBody.scope).toBe("mcp:read");
    expect(storedScopes()).toEqual([
      JSON.stringify(["mcp:read", "mcp:write"]),
      JSON.stringify(["mcp:read"]),
    ]);
  });

  test("rejects unsupported grant types and missing parameters with 400 and no-store", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);

    for (const grantType of ["client_credentials", "refresh_token"]) {
      const res = await postToken(env, tokenFields(code, client.clientId, { grant_type: grantType }));
      await expectTokenError(res, 400, "unsupported_grant_type");
    }
    const missingGrant = await postToken(
      env,
      tokenFields(code, client.clientId, { grant_type: undefined }),
    );
    await expectTokenError(missingGrant, 400, "invalid_request");

    for (const missing of ["code", "client_id", "redirect_uri", "code_verifier"] as const) {
      const res = await postToken(env, tokenFields(code, client.clientId, { [missing]: undefined }));
      await expectTokenError(res, 400, "invalid_request");
    }
    const badJson = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
      env,
    );
    await expectTokenError(badJson, 400, "invalid_request");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);

    const ok = await postToken(env, tokenFields(code, client.clientId));
    expect(ok.status).toBe(200);
    expect(countRows(db, "workspace_mcp_tokens")).toBe(1);
  });

  test("rejects wrong verifier, redirect_uri, client_id and invalid verifier with invalid_grant and zero tokens", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const other = await registerClient(db, ["http://127.0.0.1:8080/other"], "Other Client");
    const { code } = await issueCode(env, db, client);

    const failures: Array<Record<string, string | undefined>> = [
      { code_verifier: "w".repeat(64) },
      { code_verifier: "short" },
      { redirect_uri: "http://127.0.0.1:9999/cb" },
      { client_id: other.clientId },
    ];
    for (const overrides of failures) {
      const res = await postToken(env, tokenFields(code, client.clientId, overrides));
      await expectTokenError(res, 400, "invalid_grant");
    }
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);

    const ok = await postToken(env, tokenFields(code, client.clientId));
    expect(ok.status).toBe(200);
    expect(countRows(db, "workspace_mcp_tokens")).toBe(1);

    const replay = await postToken(env, tokenFields(code, client.clientId));
    await expectTokenError(replay, 400, "invalid_grant");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(1);
  });

  test("rejects an expired code with invalid_grant and zero tokens", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);
    db.raw
      .prepare("UPDATE mcp_oauth_codes SET expires_at = ?")
      .run(new Date(Date.now() - 1000).toISOString());
    const res = await postToken(env, tokenFields(code, client.clientId));
    await expectTokenError(res, 400, "invalid_grant");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);
  });

  test("Pro-to-Free downgrade before exchange returns 403 access_denied and mints zero tokens", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);
    db.raw
      .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = ?")
      .run(PRO_WS);
    const res = await postToken(env, tokenFields(code, client.clientId));
    const body = await expectTokenError(res, 403, "access_denied");
    expect(body.error_description).toBe("Remote MCP requires a Pro workspace plan.");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);
  });

  test("Pro-gate token error_description stays ASCII under a Chinese locale", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);
    db.raw
      .prepare("UPDATE workspace_subscriptions SET plan_id = 'free' WHERE workspace_id = ?")
      .run(PRO_WS);
    const res = await worker.fetch(
      new Request(`${ORIGIN}/mcp/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "Accept-Language": "zh-CN,zh;q=0.9",
          Cookie: "mstar_locale=zh_CN",
        },
        body: new URLSearchParams(tokenFields(code, client.clientId)).toString(),
      }),
      env,
    );
    const body = await expectTokenError(res, 403, "access_denied");
    expect(body.error_description).toBe("Remote MCP requires a Pro workspace plan.");
    expect(/^[\x20-\x7E]+$/.test(body.error_description as string)).toBe(true);
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);
  });

  test("deleted workspace before exchange returns 403 access_denied and mints zero tokens", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);
    db.raw
      .prepare("UPDATE workspaces SET deleted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), PRO_WS);
    const res = await postToken(env, tokenFields(code, client.clientId));
    const body = await expectTokenError(res, 403, "access_denied");
    expect(body.error_description).toBe("Remote MCP requires a Pro workspace plan.");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);
  });

  test("token cap returns a clear 400 invalid_request with zero additional tokens", async () => {
    const { db, env } = fixture();
    for (let index = 0; index < 10; index += 1) {
      const minted = await mintWorkspaceMcpToken(db, {
        workspaceId: PRO_WS,
        label: `cap-${index}`,
        createdBy: OWNER,
        now: new Date().toISOString(),
        masterKey: MASTER_KEY,
      });
      expect(minted.kind).toBe("ok");
    }
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);
    const res = await postToken(env, tokenFields(code, client.clientId));
    const body = await expectTokenError(res, 400, "invalid_request");
    expect(body.error_description).toBe("Workspace MCP token limit reached.");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(10);
  });

  test("self-hosted mode allows a free workspace to exchange a code", async () => {
    const db = createMigratedTestD1();
    insertWorkspace(db, PRO_WS, "pro-ws", "Pro Workspace");
    insertWorkspace(db, FREE_WS, "free-ws", "Free Workspace");
    seedSubscription(db, FREE_WS, "free");
    seedWorkspaceMember(db, FREE_WS, OWNER, "owner");
    const env = envFor(db, { DEPLOYMENT_MODE: "self-hosted" });
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client, { workspaceId: FREE_WS });
    const res = await postToken(env, tokenFields(code, client.clientId));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.access_token).toMatch(/^msm_/);
    expect(body.token_type).toBe("Bearer");
    expect(body.workspace_id).toBe(FREE_WS);
    expect(countRows(db, "workspace_mcp_tokens")).toBe(1);
  });

  test("missing signing key returns 503 server_error with zero tokens", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db);
    const { code } = await issueCode(env, db, client);
    const res = await postToken(
      envFor(db, { DASHBOARD_ENCRYPTION_KEY: undefined }),
      tokenFields(code, client.clientId),
    );
    const body = await expectTokenError(res, 503, "server_error");
    expect(body.error_description).toBe("MCP token signing is not configured.");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(0);
  });

  test("HTTP token replay returns 400 invalid_grant with no-store and mints one token", async () => {
    const { db, env } = fixture();
    const client = await registerClient(db, [REDIRECT_URI], "Replay Client");
    const { code } = await issueCode(env, db, client);
    const before = countRows(db, "workspace_mcp_tokens");

    const first = await postToken(env, tokenFields(code, client.clientId));
    expect(first.status).toBe(200);
    expect(countRows(db, "workspace_mcp_tokens")).toBe(before + 1);

    const replay = await postToken(env, tokenFields(code, client.clientId));
    await expectTokenError(replay, 400, "invalid_grant");
    expect(countRows(db, "workspace_mcp_tokens")).toBe(before + 1);
  });

  test("Settings HTTP routes list and revoke an OAuth-issued token and kill /mcp access", async () => {
    const { db } = fixture();
    const env = envFor(db, {
      GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    });
    const client = await registerClient(db, [REDIRECT_URI], "Settings Client");
    const { code } = await issueCode(env, db, client, { workspaceId: PRO_WS });
    const tokenRes = await postToken(env, tokenFields(code, client.clientId));
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };

    const before = await postMcpToolsList(env, accessToken);
    expect(before.status).toBe(200);

    const cookie = await sessionCookie(OWNER);
    const listRes = await worker.fetch(
      new Request(`${ORIGIN}/dashboard/pro-ws/api/settings/mcp-tokens`, {
        method: "GET",
        headers: { Accept: "application/json", Cookie: cookie },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      tokens: Array<{ id: string; label: string; createdBy: string; revokedAt: string | null }>;
      mcp_allowed: boolean;
      plan_id: string;
    };
    expect(listBody.mcp_allowed).toBe(true);
    expect(listBody.plan_id).toBe("pro");
    const row = listBody.tokens.find((entry) => entry.label === "OAuth: Settings Client");
    expect(row).toBeDefined();
    expect(row!.createdBy).toBe(OWNER);
    expect(row!.revokedAt).toBeNull();

    const revokeRes = await worker.fetch(
      new Request(`${ORIGIN}/dashboard/pro-ws/api/settings/mcp-tokens/${row!.id}`, {
        method: "DELETE",
        headers: { Accept: "application/json", Cookie: cookie },
      }),
      env,
    );
    expect(revokeRes.status).toBe(200);
    const revokeBody = (await revokeRes.json()) as { token: { revokedAt: string | null } };
    expect(revokeBody.token.revokedAt).not.toBeNull();

    const after = await postMcpToolsList(env, accessToken);
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  test("long distinct client names receive distinct labels within 64 chars", async () => {
    const { db, env } = fixture();
    const shared = "M".repeat(52);
    const first = await registerClient(db, [REDIRECT_URI], `${shared}${"A".repeat(68)}`);
    let second = await registerClient(db, [REDIRECT_URI], `${shared}${"B".repeat(68)}`);
    for (let attempt = 1; attempt < 20 && second.clientId.slice(-4) === first.clientId.slice(-4); attempt++) {
      second = await registerClient(db, [REDIRECT_URI], `${shared}${"B".repeat(68)}`);
    }
    expect(second.clientId.slice(-4)).not.toBe(first.clientId.slice(-4));
    expect(first.clientName).toHaveLength(120);
    expect(second.clientName).toHaveLength(120);
    expect(first.clientName).not.toBe(second.clientName);

    for (const client of [first, second]) {
      const { code } = await issueCode(env, db, client);
      const res = await postToken(env, tokenFields(code, client.clientId));
      expect(res.status).toBe(200);
    }

    const rows = await listWorkspaceMcpTokens(db, PRO_WS);
    const labels = rows.map((row) => row.label).filter((label) => label.startsWith("OAuth: "));
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
    for (const label of labels) {
      expect(label.length).toBeLessThanOrEqual(64);
      expect(label.startsWith("OAuth: ")).toBe(true);
      expect(label).toMatch(/#[A-Za-z0-9_-]{4}$/);
    }
    expect(labels).toContain(`OAuth: ${shared}#${first.clientId.slice(-4)}`);
    expect(labels).toContain(`OAuth: ${shared}#${second.clientId.slice(-4)}`);
  });
});
