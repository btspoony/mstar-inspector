import { base64urlEncode, randomToken, timingSafeEqual } from "../dashboard/session";
import type { D1Like } from "./types";

/** Scopes a remote MCP OAuth client may request. */
export const MCP_OAUTH_SCOPES = ["mcp:read", "mcp:write"] as const;

/** Default scope granted when an authorization request omits `scope`. */
export const MCP_OAUTH_DEFAULT_SCOPE = "mcp:read";

/** Never-used clients older than this are pruned by the cron sweep. */
export const MCP_OAUTH_CLIENT_RETENTION_DAYS = 30;

/** Lifetime of a pending authorization request (10 minutes). */
export const MCP_OAUTH_AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;

/** Lifetime of an issued authorization code (5 minutes). */
export const MCP_OAUTH_CODE_TTL_MS = 5 * 60 * 1000;

const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 120;
const DEFAULT_CLIENT_NAME = "MCP Client";
const CLIENT_ID_BYTES = 18;
const AUTH_REQUEST_ID_BYTES = 18;
const CODE_BYTES = 32;
const CLIENT_ID_PREFIX = "mco_";
const AUTH_REQUEST_ID_PREFIX = "mor_";
const CODE_PREFIX = "moc_";
const CLIENT_SELECT_SQL = `SELECT client_id, client_name, redirect_uris_json, created_at, last_used_at
   FROM mcp_oauth_clients WHERE client_id = ?`;
const AUTH_REQUEST_SELECT_SQL = `SELECT id, client_id, redirect_uri, code_challenge, code_challenge_method,
          state, scope, csrf_token_hash, created_at, expires_at, consumed_at
   FROM mcp_oauth_auth_requests WHERE id = ?`;
const CODE_SELECT_SQL = `SELECT code_hash, client_id, workspace_id, actor, redirect_uri, code_challenge,
          scope, created_at, expires_at, used_at
   FROM mcp_oauth_codes WHERE code_hash = ?`;
const LOOPBACK_HOSTS: Record<string, true> = {
  "127.0.0.1": true,
  localhost: true,
  "[::1]": true,
  "::1": true,
};

const enc = new TextEncoder();

/** One registered public OAuth client. */
export type McpOAuthClient = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
  lastUsedAt: string | null;
};

/** One pending or consumed authorization request. */
export type McpOAuthAuthRequest = {
  id: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string | null;
  scope: string;
  csrfTokenHash: string | null;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
};

/** One single-use authorization code row; the raw code is never stored. */
export type McpOAuthCode = {
  codeHash: string;
  clientId: string;
  workspaceId: string;
  actor: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
};

export type RegisterMcpOAuthClientOutcome =
  | { kind: "ok"; client: McpOAuthClient }
  | { kind: "invalid"; error: string };

export type ConsumeMcpOAuthCodeOutcome =
  | { kind: "ok"; code: McpOAuthCode }
  | { kind: "invalid_grant" };

type ClientRow = {
  client_id: string;
  client_name: string;
  redirect_uris_json: string;
  created_at: string;
  last_used_at: string | null;
};

type AuthRequestRow = {
  id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string | null;
  scope: string;
  csrf_token_hash: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
};

type CodeRow = {
  code_hash: string;
  client_id: string;
  workspace_id: string;
  actor: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
};

function resolveNow(now?: string): string {
  return now ?? new Date().toISOString();
}

function expiresAtFrom(now: string, ttlMs: number): string {
  return new Date(Date.parse(now) + ttlMs).toISOString();
}

function isExpired(expiresAt: string, now: string): boolean {
  return Date.parse(expiresAt) <= Date.parse(now);
}

function mapClientRow(row: ClientRow): McpOAuthClient | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.redirect_uris_json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !parsed.every((uri) => typeof uri === "string")) {
    return null;
  }
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris: parsed,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function mapAuthRequestRow(row: AuthRequestRow): McpOAuthAuthRequest {
  return {
    id: row.id,
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    codeChallengeMethod: row.code_challenge_method,
    state: row.state,
    scope: row.scope,
    csrfTokenHash: row.csrf_token_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
  };
}

function mapCodeRow(row: CodeRow): McpOAuthCode {
  return {
    codeHash: row.code_hash,
    clientId: row.client_id,
    workspaceId: row.workspace_id,
    actor: row.actor,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    scope: row.scope,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

/**
 * Strict redirect URI check: loopback `http` or any `https` with a host, no
 * fragment, userinfo, wildcard, whitespace/control characters, and at most
 * 2048 characters.
 */
export function validateRedirectUri(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  if (value.includes("#") || value.includes("*")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.hash !== "") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.hostname === "") return false;
  if (url.protocol === "http:" && LOOPBACK_HOSTS[url.hostname] !== true) return false;
  return true;
}

/** Validate a dynamic client registration `redirect_uris` list: 1..10 unique valid URIs. */
export function validateRedirectUris(
  values: unknown,
): { ok: true; uris: string[] } | { ok: false; error: string } {
  if (!Array.isArray(values)) {
    return { ok: false, error: "redirect_uris must be an array." };
  }
  if (values.length < 1 || values.length > MAX_REDIRECT_URIS) {
    return { ok: false, error: "redirect_uris must contain between 1 and 10 entries." };
  }
  const uris: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !validateRedirectUri(value)) {
      return { ok: false, error: "redirect_uris contains an invalid URI." };
    }
    if (seen.has(value)) {
      return { ok: false, error: "redirect_uris contains a duplicate URI." };
    }
    seen.add(value);
    uris.push(value);
  }
  return { ok: true, uris };
}

/** S256 code challenge shape: 43 base64url characters, no padding. */
export function isValidPkceChallenge(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** RFC 7636 code verifier: unreserved characters, 43..128 long. */
export function isValidPkceVerifier(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

/** Lowercase hex SHA-256 of the UTF-8 encoded value. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(value));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Register a public OAuth client with a random `mco_` id. Invalid redirect
 * URIs return `invalid` without writing a row.
 */
export async function registerMcpOAuthClient(
  db: D1Like,
  input: { clientName?: string | null; redirectUris: unknown; now?: string },
): Promise<RegisterMcpOAuthClientOutcome> {
  const validated = validateRedirectUris(input.redirectUris);
  if (!validated.ok) return { kind: "invalid", error: validated.error };
  const trimmed = (input.clientName ?? "").trim();
  const clientName = (trimmed.length > 0 ? trimmed : DEFAULT_CLIENT_NAME).slice(
    0,
    MAX_CLIENT_NAME_LENGTH,
  );
  const clientId = `${CLIENT_ID_PREFIX}${randomToken(CLIENT_ID_BYTES)}`;
  const createdAt = resolveNow(input.now);
  await db
    .prepare(
      `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, created_at, last_used_at)
       VALUES (?, ?, ?, ?, NULL)`,
    )
    .bind(clientId, clientName, JSON.stringify(validated.uris), createdAt)
    .run();
  return {
    kind: "ok",
    client: {
      clientId,
      clientName,
      redirectUris: validated.uris,
      createdAt,
      lastUsedAt: null,
    },
  };
}

/** Look up one registered client; `null` when absent or malformed. */
export async function getMcpOAuthClient(
  db: D1Like,
  clientId: string,
): Promise<McpOAuthClient | null> {
  const row = await db.prepare(CLIENT_SELECT_SQL).bind(clientId).first<ClientRow>();
  return row ? mapClientRow(row) : null;
}

/** Create a pending authorization request expiring in 10 minutes. */
export async function createMcpOAuthAuthRequest(
  db: D1Like,
  input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state?: string | null;
    scope: string;
    now?: string;
  },
): Promise<McpOAuthAuthRequest> {
  const id = `${AUTH_REQUEST_ID_PREFIX}${randomToken(AUTH_REQUEST_ID_BYTES)}`;
  const createdAt = resolveNow(input.now);
  const expiresAt = expiresAtFrom(createdAt, MCP_OAUTH_AUTH_REQUEST_TTL_MS);
  const state = input.state ?? null;
  await db
    .prepare(`DELETE FROM mcp_oauth_auth_requests WHERE expires_at <= ?`)
    .bind(createdAt)
    .run();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_auth_requests
         (id, client_id, redirect_uri, code_challenge, code_challenge_method,
          state, scope, csrf_token_hash, created_at, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, 'S256', ?, ?, NULL, ?, ?, NULL)`,
    )
    .bind(
      id,
      input.clientId,
      input.redirectUri,
      input.codeChallenge,
      state,
      input.scope,
      createdAt,
      expiresAt,
    )
    .run();
  return {
    id,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: "S256",
    state,
    scope: input.scope,
    csrfTokenHash: null,
    createdAt,
    expiresAt,
    consumedAt: null,
  };
}

/** Look up one authorization request by id; `null` when absent. */
export async function getMcpOAuthAuthRequest(
  db: D1Like,
  id: string,
): Promise<McpOAuthAuthRequest | null> {
  const row = await db.prepare(AUTH_REQUEST_SELECT_SQL).bind(id).first<AuthRequestRow>();
  return row ? mapAuthRequestRow(row) : null;
}

/** Persist the SHA-256 hash of the request's CSRF token; true when a row changed. */
export async function setMcpOAuthAuthRequestCsrfHash(
  db: D1Like,
  input: { id: string; csrfTokenHash: string },
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE mcp_oauth_auth_requests SET csrf_token_hash = ? WHERE id = ?`)
    .bind(input.csrfTokenHash, input.id)
    .run();
  return result.meta.changes === 1;
}

/**
 * Atomically consume a pending, unexpired authorization request. Returns the
 * consumed row exactly once; replay, expiry and unknown ids return `null`.
 */
export async function consumeMcpOAuthAuthRequest(
  db: D1Like,
  input: { id: string; now: string },
): Promise<McpOAuthAuthRequest | null> {
  const result = await db
    .prepare(
      `UPDATE mcp_oauth_auth_requests SET consumed_at = ?
       WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
    .bind(input.now, input.id, input.now)
    .run();
  if (result.meta.changes !== 1) return null;
  return getMcpOAuthAuthRequest(db, input.id);
}

/**
 * Issue a single-use authorization code: the raw `moc_` code is returned once
 * and only its SHA-256 hex hash is stored, expiring in 5 minutes.
 */
export async function issueMcpOAuthCode(
  db: D1Like,
  input: {
    clientId: string;
    workspaceId: string;
    actor: string;
    redirectUri: string;
    codeChallenge: string;
    scope: string;
    now?: string;
  },
): Promise<{ code: string; expiresAt: string }> {
  const code = `${CODE_PREFIX}${randomToken(CODE_BYTES)}`;
  const codeHash = await sha256Hex(code);
  const createdAt = resolveNow(input.now);
  const expiresAt = expiresAtFrom(createdAt, MCP_OAUTH_CODE_TTL_MS);
  await db
    .prepare(`DELETE FROM mcp_oauth_codes WHERE expires_at <= ?`)
    .bind(createdAt)
    .run();
  await db
    .prepare(
      `INSERT INTO mcp_oauth_codes
         (code_hash, client_id, workspace_id, actor, redirect_uri, code_challenge,
          scope, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(
      codeHash,
      input.clientId,
      input.workspaceId,
      input.actor,
      input.redirectUri,
      input.codeChallenge,
      input.scope,
      createdAt,
      expiresAt,
    )
    .run();
  return { code, expiresAt };
}

/**
 * Verify and atomically consume an authorization code. Every failure before the
 * conditional UPDATE leaves the row unused; a replay or concurrent consume
 * fails the `used_at IS NULL` guard and returns `invalid_grant`.
 */
export async function consumeMcpOAuthCode(
  db: D1Like,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    now?: string;
  },
): Promise<ConsumeMcpOAuthCodeOutcome> {
  const now = resolveNow(input.now);
  const codeHash = await sha256Hex(input.code);
  const row = await db.prepare(CODE_SELECT_SQL).bind(codeHash).first<CodeRow>();
  if (!row) return { kind: "invalid_grant" };
  if (row.used_at !== null) return { kind: "invalid_grant" };
  if (isExpired(row.expires_at, now)) return { kind: "invalid_grant" };
  if (row.client_id !== input.clientId) return { kind: "invalid_grant" };
  if (row.redirect_uri !== input.redirectUri) return { kind: "invalid_grant" };
  if (!isValidPkceVerifier(input.codeVerifier)) return { kind: "invalid_grant" };
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input.codeVerifier));
  const computedChallenge = base64urlEncode(new Uint8Array(digest));
  if (
    !timingSafeEqual(enc.encode(computedChallenge), enc.encode(row.code_challenge))
  ) {
    return { kind: "invalid_grant" };
  }
  const result = await db
    .prepare(
      `UPDATE mcp_oauth_codes SET used_at = ?
       WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
    )
    .bind(now, codeHash, now)
    .run();
  if (result.meta.changes !== 1) return { kind: "invalid_grant" };
  return {
    kind: "ok",
    code: mapCodeRow({ ...row, used_at: now }),
  };
}

/** Best-effort refresh of a client's `last_used_at`; a failing write never throws. */
export async function touchMcpOAuthClient(
  db: D1Like,
  input: { clientId: string; now?: string },
): Promise<void> {
  try {
    await db
      .prepare(`UPDATE mcp_oauth_clients SET last_used_at = ? WHERE client_id = ?`)
      .bind(resolveNow(input.now), input.clientId)
      .run();
  } catch {
    // last_used_at is advisory; a failing write must not break token exchange.
  }
}

/**
 * Delete stale never-used OAuth clients: older than the retention window, no
 * `last_used_at`, and no active (unexpired) authorization request or code.
 */
export async function pruneStaleMcpOAuthClients(db: D1Like, now?: string): Promise<number> {
  const nowIso = resolveNow(now);
  const cutoff = new Date(
    Date.parse(nowIso) - MCP_OAUTH_CLIENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const result = await db
    .prepare(
      `DELETE FROM mcp_oauth_clients
        WHERE last_used_at IS NULL
          AND created_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM mcp_oauth_auth_requests r
             WHERE r.client_id = mcp_oauth_clients.client_id AND r.expires_at > ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM mcp_oauth_codes c
             WHERE c.client_id = mcp_oauth_clients.client_id AND c.expires_at > ?
          )`,
    )
    .bind(cutoff, nowIso, nowIso)
    .run();
  return result.meta.changes;
}
