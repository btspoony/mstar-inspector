import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  MCP_OAUTH_AUTH_REQUEST_TTL_MS,
  MCP_OAUTH_CODE_TTL_MS,
  MCP_OAUTH_DEFAULT_SCOPE,
  MCP_OAUTH_SCOPES,
  consumeMcpOAuthAuthRequest,
  consumeMcpOAuthCode,
  createMcpOAuthAuthRequest,
  getMcpOAuthAuthRequest,
  getMcpOAuthClient,
  isValidPkceChallenge,
  isValidPkceVerifier,
  issueMcpOAuthCode,
  registerMcpOAuthClient,
  setMcpOAuthAuthRequestCsrfHash,
  sha256Hex,
  touchMcpOAuthClient,
  validateRedirectUri,
  validateRedirectUris,
} from "../../src/store/mcp-oauth";
import { createMigratedTestD1, type TestD1 } from "./helpers";

const NOW = "2026-12-27T10:00:00.000Z";
const T_PLUS_1M = "2026-12-27T10:01:00.000Z";
const T_PLUS_5M = "2026-12-27T10:05:00.000Z";
const T_PLUS_6M = "2026-12-27T10:06:00.000Z";
const T_PLUS_10M = "2026-12-27T10:10:00.000Z";
const WORKSPACE_ID = "ws_oauth_test";
const REDIRECT_URI = "http://127.0.0.1:8080/cb";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function seedWorkspace(db: TestD1, id: string, now: string): void {
  db.raw
    .prepare(
      `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
       VALUES (?1, ?2, ?3, NULL, ?4, NULL)`,
    )
    .run(id, id, `Workspace ${id}`, now);
}

async function setup() {
  const db = createMigratedTestD1();
  seedWorkspace(db, WORKSPACE_ID, NOW);
  const registered = await registerMcpOAuthClient(db, {
    clientName: "Test Client",
    redirectUris: [REDIRECT_URI],
    now: NOW,
  });
  if (registered.kind !== "ok") throw new Error(registered.error);
  return { db, client: registered.client };
}

function clientCount(db: TestD1): number {
  const row = db.raw.query(`SELECT COUNT(*) AS count FROM mcp_oauth_clients`).get() as {
    count: number;
  };
  return row.count;
}

function codeRows(db: TestD1): Array<Record<string, unknown>> {
  return db.raw.query(`SELECT * FROM mcp_oauth_codes`).all() as Array<Record<string, unknown>>;
}

describe("constants", () => {
  test("exposes scopes, default scope and TTLs", () => {
    expect([...MCP_OAUTH_SCOPES]).toEqual(["mcp:read", "mcp:write"]);
    expect(MCP_OAUTH_DEFAULT_SCOPE).toBe("mcp:read mcp:write");
    expect(MCP_OAUTH_AUTH_REQUEST_TTL_MS).toBe(10 * 60 * 1000);
    expect(MCP_OAUTH_CODE_TTL_MS).toBe(5 * 60 * 1000);
  });
});

describe("validateRedirectUri", () => {
  test.each([
    "http://127.0.0.1:8080/cb",
    "http://localhost/cb",
    "http://[::1]:3000/cb",
    "https://client.example/cb?x=1",
    "https://client.example:8443/cb",
    "http://127.0.0.1/cb",
    "https://client.example/callback/path",
  ])("accepts %s", (uri) => {
    expect(validateRedirectUri(uri)).toBe(true);
  });

  test.each([
    "",
    "https://client.example/cb#frag",
    "https://client.example/cb#",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://user:pass@client.example/cb",
    "https://user@client.example/cb",
    "https://client.example/*",
    "https://",
    "http://example.com/cb",
    "http://localhost.evil.example/cb",
    "ftp://client.example/cb",
    "https://client.example/cb ",
    "https://client.example/cb\n",
    `https://client.example/${"a".repeat(2040)}`,
  ])("rejects %s", (uri) => {
    expect(validateRedirectUri(uri)).toBe(false);
  });

  test("rejects a URI longer than 2048 characters", () => {
    const prefix = "https://client.example/";
    const uri = prefix + "a".repeat(2048 - prefix.length + 1);
    expect(uri.length).toBe(2049);
    expect(validateRedirectUri(uri)).toBe(false);
  });
});

describe("validateRedirectUris", () => {
  test("accepts 1 entry", () => {
    const result = validateRedirectUris([REDIRECT_URI]);
    expect(result).toEqual({ ok: true, uris: [REDIRECT_URI] });
  });

  test("accepts 10 unique entries", () => {
    const uris = Array.from({ length: 10 }, (_, i) => `https://client${i}.example/cb`);
    expect(validateRedirectUris(uris)).toEqual({ ok: true, uris });
  });

  test.each([
    ["null", null],
    ["string", "https://client.example/cb"],
    ["object", { uri: REDIRECT_URI }],
    ["empty array", []],
    ["11 entries", Array.from({ length: 11 }, (_, i) => `https://client${i}.example/cb`)],
    ["duplicate entries", [REDIRECT_URI, REDIRECT_URI]],
    ["non-string entry", [123]],
    ["invalid entry", [REDIRECT_URI, "http://example.com/cb"]],
  ])("rejects %s", (_label, value) => {
    const result = validateRedirectUris(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});

describe("PKCE validation", () => {
  test("isValidPkceChallenge accepts 43-char base64url only", () => {
    expect(isValidPkceChallenge(CHALLENGE)).toBe(true);
    expect(isValidPkceChallenge("A".repeat(43))).toBe(true);
    expect(isValidPkceChallenge("A".repeat(42))).toBe(false);
    expect(isValidPkceChallenge("A".repeat(44))).toBe(false);
    expect(isValidPkceChallenge(`${"A".repeat(42)}=`)).toBe(false);
    expect(isValidPkceChallenge(`${"A".repeat(42)}+`)).toBe(false);
    expect(isValidPkceChallenge(`${"A".repeat(42)}/`)).toBe(false);
    expect(isValidPkceChallenge(`${"A".repeat(42)}!`)).toBe(false);
    expect(isValidPkceChallenge("")).toBe(false);
  });

  test("isValidPkceVerifier enforces RFC 7636 charset and 43..128 length", () => {
    expect(isValidPkceVerifier("v".repeat(43))).toBe(true);
    expect(isValidPkceVerifier("v".repeat(128))).toBe(true);
    expect(isValidPkceVerifier(`${"a".repeat(39)}-._~`)).toBe(true);
    expect(isValidPkceVerifier("v".repeat(42))).toBe(false);
    expect(isValidPkceVerifier("v".repeat(129))).toBe(false);
    expect(isValidPkceVerifier(`${"v".repeat(42)}!`)).toBe(false);
    expect(isValidPkceVerifier(`${"v".repeat(42)} `)).toBe(false);
    expect(isValidPkceVerifier("")).toBe(false);
  });

  test("sha256Hex returns lowercase hex SHA-256", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});

describe("registerMcpOAuthClient / getMcpOAuthClient", () => {
  test("registers an opaque mco_ client and stores redirect_uris_json", async () => {
    const db = createMigratedTestD1();
    const uris = [REDIRECT_URI, "https://client.example/cb"];
    const result = await registerMcpOAuthClient(db, {
      clientName: "  My IDE  ",
      redirectUris: uris,
      now: NOW,
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.client.clientId).toMatch(/^mco_[A-Za-z0-9_-]{24}$/);
    expect(result.client.clientName).toBe("My IDE");
    expect(result.client.redirectUris).toEqual(uris);
    expect(result.client.createdAt).toBe(NOW);
    expect(result.client.lastUsedAt).toBeNull();

    const row = db.raw
      .query(`SELECT redirect_uris_json, created_at, last_used_at FROM mcp_oauth_clients`)
      .get() as {
      redirect_uris_json: string;
      created_at: string;
      last_used_at: string | null;
    };
    expect(row.redirect_uris_json).toBe(JSON.stringify(uris));
    expect(row.created_at).toBe(NOW);
    expect(row.last_used_at).toBeNull();

    const loaded = await getMcpOAuthClient(db, result.client.clientId);
    expect(loaded).toEqual(result.client);
  });

  test("generates distinct opaque client ids", async () => {
    const db = createMigratedTestD1();
    const first = await registerMcpOAuthClient(db, { redirectUris: [REDIRECT_URI] });
    const second = await registerMcpOAuthClient(db, { redirectUris: [REDIRECT_URI] });
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("registration failed");
    expect(first.client.clientId).not.toBe(second.client.clientId);
  });

  test("defaults client_name when omitted or blank", async () => {
    const db = createMigratedTestD1();
    const omitted = await registerMcpOAuthClient(db, { redirectUris: [REDIRECT_URI] });
    const blank = await registerMcpOAuthClient(db, {
      clientName: "   ",
      redirectUris: [REDIRECT_URI],
    });
    if (omitted.kind !== "ok" || blank.kind !== "ok") throw new Error("registration failed");
    expect(omitted.client.clientName).toBe("MCP Client");
    expect(blank.client.clientName).toBe("MCP Client");
  });

  test("truncates client_name to 120 characters", async () => {
    const db = createMigratedTestD1();
    const result = await registerMcpOAuthClient(db, {
      clientName: "n".repeat(200),
      redirectUris: [REDIRECT_URI],
    });
    if (result.kind !== "ok") throw new Error("registration failed");
    expect(result.client.clientName).toBe("n".repeat(120));
  });

  test("rejects invalid redirect URIs with zero rows written", async () => {
    const db = createMigratedTestD1();
    const result = await registerMcpOAuthClient(db, {
      redirectUris: ["http://example.com/cb"],
      now: NOW,
    });
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.error.length).toBeGreaterThan(0);
    expect(clientCount(db)).toBe(0);
  });

  test("getMcpOAuthClient returns null when absent", async () => {
    const db = createMigratedTestD1();
    expect(await getMcpOAuthClient(db, "mco_missing")).toBeNull();
  });

  test("touchMcpOAuthClient updates last_used_at best-effort", async () => {
    const { db, client } = await setup();
    await touchMcpOAuthClient(db, { clientId: client.clientId, now: T_PLUS_1M });
    const touched = await getMcpOAuthClient(db, client.clientId);
    expect(touched?.lastUsedAt).toBe(T_PLUS_1M);

    await expect(
      touchMcpOAuthClient(db, { clientId: "mco_missing", now: T_PLUS_1M }),
    ).resolves.toBeUndefined();
  });
});

describe("auth requests", () => {
  test("create sets a 10-minute TTL and null CSRF/consumed state", async () => {
    const { db, client } = await setup();
    const request = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      state: "xyz",
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    expect(request.id).toMatch(/^mor_[A-Za-z0-9_-]{24}$/);
    expect(request.createdAt).toBe(NOW);
    expect(request.expiresAt).toBe(T_PLUS_10M);
    expect(Date.parse(request.expiresAt) - Date.parse(request.createdAt)).toBe(
      MCP_OAUTH_AUTH_REQUEST_TTL_MS,
    );
    expect(request.codeChallengeMethod).toBe("S256");
    expect(request.state).toBe("xyz");
    expect(request.scope).toBe(MCP_OAUTH_DEFAULT_SCOPE);
    expect(request.csrfTokenHash).toBeNull();
    expect(request.consumedAt).toBeNull();

    const loaded = await getMcpOAuthAuthRequest(db, request.id);
    expect(loaded).toEqual(request);
  });

  test("omitted state persists as null", async () => {
    const { db, client } = await setup();
    const request = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    expect(request.state).toBeNull();
    expect((await getMcpOAuthAuthRequest(db, request.id))?.state).toBeNull();
  });

  test("getMcpOAuthAuthRequest returns null when absent", async () => {
    const { db } = await setup();
    expect(await getMcpOAuthAuthRequest(db, "mor_missing")).toBeNull();
  });

  test("setMcpOAuthAuthRequestCsrfHash persists the hash", async () => {
    const { db, client } = await setup();
    const request = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    const csrfHash = await sha256Hex("csrf-token");
    expect(await setMcpOAuthAuthRequestCsrfHash(db, { id: request.id, csrfTokenHash: csrfHash })).toBe(
      true,
    );
    const loaded = await getMcpOAuthAuthRequest(db, request.id);
    expect(loaded?.csrfTokenHash).toBe(csrfHash);
    expect(
      await setMcpOAuthAuthRequestCsrfHash(db, { id: "mor_missing", csrfTokenHash: csrfHash }),
    ).toBe(false);
  });

  test("consume succeeds once and rejects replay, expiry and unknown id", async () => {
    const { db, client } = await setup();
    const request = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    const consumed = await consumeMcpOAuthAuthRequest(db, { id: request.id, now: T_PLUS_5M });
    expect(consumed?.id).toBe(request.id);
    expect(consumed?.consumedAt).toBe(T_PLUS_5M);
    expect(await consumeMcpOAuthAuthRequest(db, { id: request.id, now: T_PLUS_5M })).toBeNull();
    expect((await getMcpOAuthAuthRequest(db, request.id))?.consumedAt).toBe(T_PLUS_5M);

    const expired = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    expect(await consumeMcpOAuthAuthRequest(db, { id: expired.id, now: T_PLUS_10M })).toBeNull();
    expect((await getMcpOAuthAuthRequest(db, expired.id))?.consumedAt).toBeNull();

    expect(await consumeMcpOAuthAuthRequest(db, { id: "mor_missing", now: NOW })).toBeNull();
  });

  test("prunes expired requests on the next create while keeping unexpired rows", async () => {
    const { db, client } = await setup();
    const expired = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    const live = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: T_PLUS_5M,
    });
    expect((await consumeMcpOAuthAuthRequest(db, { id: live.id, now: T_PLUS_6M }))?.id).toBe(
      live.id,
    );

    const fresh = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: T_PLUS_10M,
    });
    expect(await getMcpOAuthAuthRequest(db, expired.id)).toBeNull();
    expect((await getMcpOAuthAuthRequest(db, live.id))?.consumedAt).toBe(T_PLUS_6M);
    expect((await getMcpOAuthAuthRequest(db, fresh.id))?.id).toBe(fresh.id);
    const rows = db.raw.query("SELECT id FROM mcp_oauth_auth_requests").all() as Array<{ id: string }>;
    expect(rows.map((row) => row.id).sort()).toEqual([fresh.id, live.id].sort());
  });
});

describe("authorization codes", () => {
  async function issue(db: TestD1, clientId: string, now = NOW) {
    return issueMcpOAuthCode(db, {
      clientId,
      workspaceId: WORKSPACE_ID,
      actor: "octocat",
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now,
    });
  }

  test("issue returns raw moc_ code, stores only its SHA-256 hash, 5-minute TTL", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    expect(issued.code).toMatch(/^moc_[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt).toBe(T_PLUS_5M);
    expect(Date.parse(issued.expiresAt) - Date.parse(NOW)).toBe(MCP_OAUTH_CODE_TTL_MS);

    const rows = codeRows(db);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.code_hash).toBe(await sha256Hex(issued.code));
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.client_id).toBe(client.clientId);
    expect(row.workspace_id).toBe(WORKSPACE_ID);
    expect(row.actor).toBe("octocat");
    expect(row.redirect_uri).toBe(REDIRECT_URI);
    expect(row.code_challenge).toBe(CHALLENGE);
    expect(row.scope).toBe(MCP_OAUTH_DEFAULT_SCOPE);
    expect(row.created_at).toBe(NOW);
    expect(row.expires_at).toBe(T_PLUS_5M);
    expect(row.used_at).toBeNull();
    expect(JSON.stringify(rows)).not.toContain(issued.code);
  });

  test("consume succeeds once, then replay returns invalid_grant", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const consumed = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(consumed.kind).toBe("ok");
    if (consumed.kind !== "ok") return;
    expect(consumed.code.workspaceId).toBe(WORKSPACE_ID);
    expect(consumed.code.actor).toBe("octocat");
    expect(consumed.code.clientId).toBe(client.clientId);
    expect(consumed.code.redirectUri).toBe(REDIRECT_URI);
    expect(consumed.code.scope).toBe(MCP_OAUTH_DEFAULT_SCOPE);
    expect(consumed.code.usedAt).toBe(T_PLUS_1M);

    const replay = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(replay).toEqual({ kind: "invalid_grant" });
  });

  test("expired code returns invalid_grant without marking used", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const result = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_5M,
    });
    expect(result).toEqual({ kind: "invalid_grant" });
    expect(codeRows(db)[0]?.used_at).toBeNull();
  });

  test("wrong verifier returns invalid_grant and does not mark the code used", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const wrong = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: "w".repeat(43),
      now: T_PLUS_1M,
    });
    expect(wrong).toEqual({ kind: "invalid_grant" });
    expect(codeRows(db)[0]?.used_at).toBeNull();

    const correct = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(correct.kind).toBe("ok");
  });

  test("wrong clientId returns invalid_grant without marking used", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const wrong = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: "mco_other",
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(wrong).toEqual({ kind: "invalid_grant" });
    expect(codeRows(db)[0]?.used_at).toBeNull();
  });

  test("wrong redirectUri returns invalid_grant without marking used", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const wrong = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: "http://localhost:8080/cb",
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(wrong).toEqual({ kind: "invalid_grant" });
    expect(codeRows(db)[0]?.used_at).toBeNull();
  });

  test("unknown code returns invalid_grant", async () => {
    const { db, client } = await setup();
    const result = await consumeMcpOAuthCode(db, {
      code: `moc_${"A".repeat(43)}`,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(result).toEqual({ kind: "invalid_grant" });
  });

  test.each([
    ["42 chars", "v".repeat(42)],
    ["129 chars", "v".repeat(129)],
    ["invalid char", `${"v".repeat(42)}!`],
    ["empty", ""],
  ])("verifier violation (%s) returns invalid_grant without marking used", async (_label, verifier) => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const result = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifier,
      now: T_PLUS_1M,
    });
    expect(result).toEqual({ kind: "invalid_grant" });
    expect(codeRows(db)[0]?.used_at).toBeNull();
  });

  test.each([
    ["43 chars", "v".repeat(43)],
    ["128 chars", "v".repeat(128)],
  ])("accepts a valid verifier of %s", async (_label, verifier) => {
    const { db, client } = await setup();
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const issued = await issueMcpOAuthCode(db, {
      clientId: client.clientId,
      workspaceId: WORKSPACE_ID,
      actor: "octocat",
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      scope: MCP_OAUTH_DEFAULT_SCOPE,
      now: NOW,
    });
    const result = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifier,
      now: T_PLUS_1M,
    });
    expect(result.kind).toBe("ok");
  });

  test("S256 near-miss verifier is rejected while the exact verifier is accepted", async () => {
    expect(CHALLENGE).toBe(createHash("sha256").update(VERIFIER).digest("base64url"));
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const nearMiss = `${VERIFIER.slice(0, -1)}w`;
    expect(nearMiss).not.toBe(VERIFIER);
    expect(createHash("sha256").update(nearMiss).digest("base64url")).not.toBe(CHALLENGE);

    const rejected = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: nearMiss,
      now: T_PLUS_1M,
    });
    expect(rejected).toEqual({ kind: "invalid_grant" });
    expect(codeRows(db)[0]?.used_at).toBeNull();

    const accepted = await consumeMcpOAuthCode(db, {
      code: issued.code,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeVerifier: VERIFIER,
      now: T_PLUS_1M,
    });
    expect(accepted.kind).toBe("ok");
    expect(codeRows(db)[0]?.used_at).toBe(T_PLUS_1M);
  });

  test("concurrent consume lets exactly one caller win", async () => {
    const { db, client } = await setup();
    const issued = await issue(db, client.clientId);
    const outcomes = await Promise.all([
      consumeMcpOAuthCode(db, {
        code: issued.code,
        clientId: client.clientId,
        redirectUri: REDIRECT_URI,
        codeVerifier: VERIFIER,
        now: T_PLUS_1M,
      }),
      consumeMcpOAuthCode(db, {
        code: issued.code,
        clientId: client.clientId,
        redirectUri: REDIRECT_URI,
        codeVerifier: VERIFIER,
        now: T_PLUS_1M,
      }),
    ]);
    expect(outcomes.filter((outcome) => outcome.kind === "ok")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.kind === "invalid_grant")).toHaveLength(1);
    expect(codeRows(db)[0]?.used_at).toBe(T_PLUS_1M);
  });

  test("prunes expired codes on the next issue while keeping unexpired rows", async () => {
    const { db, client } = await setup();
    const expired = await issue(db, client.clientId, NOW);
    const live = await issue(db, client.clientId, T_PLUS_1M);
    const fresh = await issue(db, client.clientId, T_PLUS_5M);
    const hashes = codeRows(db).map((row) => String(row.code_hash));
    expect(hashes).toHaveLength(2);
    expect(hashes).not.toContain(await sha256Hex(expired.code));
    expect(hashes).toContain(await sha256Hex(live.code));
    expect(hashes).toContain(await sha256Hex(fresh.code));
  });
});
