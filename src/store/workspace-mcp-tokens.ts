import { createSecretbox, SecretboxKeyError, validateSecretboxKey } from "../dashboard/secretbox";
import { base64urlEncode } from "../dashboard/session";
import { MCP_OAUTH_SCOPES } from "./mcp-oauth";
import type { D1Like } from "./types";

/** Maximum number of simultaneously active MCP tokens per workspace. */
export const MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE = 10;

/** Maximum number of MCP token metadata rows returned by one workspace listing. */
export const WORKSPACE_MCP_TOKEN_LIST_LIMIT = 100;

const AAD_PREFIX = "workspace_mcp_tokens.secret_enc:";
const TOKEN_BYTES = 32;
const TOKEN_PREFIX = "msm_";
const LAST_USED_THROTTLE_MS = 60_000;
const ALLOWED_SCOPES = new Set<string>(MCP_OAUTH_SCOPES);
const DEFAULT_SCOPES = ["mcp:read"] as const;
const METADATA_COLUMNS = `id, label, fingerprint,
  scopes_json AS scopesJson,
  created_by AS createdBy, created_at AS createdAt,
  last_used_at AS lastUsedAt,
  revoked_at AS revokedAt, revoked_by AS revokedBy`;
const TOKEN_INSERT_SQL = `
  INSERT INTO workspace_mcp_tokens
    (id, workspace_id, label, secret_enc, token_hash, fingerprint, scopes_json,
     created_by, created_at, last_used_at, revoked_at, revoked_by)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, NULL
   WHERE (
     SELECT COUNT(*) FROM workspace_mcp_tokens
      WHERE workspace_id = ?10 AND revoked_at IS NULL
   ) < ?11`;
const REVOKE_UPDATE_SQL = `
  UPDATE workspace_mcp_tokens
     SET revoked_at = ?1, revoked_by = ?2
   WHERE id = ?3 AND workspace_id = ?4 AND revoked_at IS NULL`;
const LOOKUP_SQL = `
  SELECT t.id, t.workspace_id AS workspaceId, t.secret_enc AS secretEnc,
         t.scopes_json AS scopesJson, t.revoked_at AS revokedAt,
         t.last_used_at AS lastUsedAt, w.deleted_at AS workspaceDeletedAt
    FROM workspace_mcp_tokens t
    JOIN workspaces w ON w.id = t.workspace_id
   WHERE t.token_hash = ?1`;
const TOUCH_LAST_USED_SQL = `
  UPDATE workspace_mcp_tokens
     SET last_used_at = ?1
   WHERE id = ?2 AND revoked_at IS NULL`;

/** Scopes granted to an authenticated MCP token; every token carries `read`. */
export type WorkspaceMcpTokenScopes = readonly string[];

/** Metadata for one stored MCP token; ciphertext, hash and plaintext are absent. */
export type WorkspaceMcpTokenMetadata = {
  id: string;
  label: string;
  fingerprint: string;
  scopesJson: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
};

type MintWorkspaceMcpTokenInput = {
  workspaceId: string;
  label: string;
  createdBy: string;
  now: string;
  masterKey?: string;
  scopes?: readonly string[];
};

type MintWorkspaceMcpTokenOutcome =
  | { kind: "ok"; token: WorkspaceMcpTokenMetadata; secret: string }
  | { kind: "limit_reached" }
  | { kind: "unconfigured" };

type RevokeWorkspaceMcpTokenOutcome =
  | { kind: "ok"; token: WorkspaceMcpTokenMetadata }
  | { kind: "not_found" };

type AuthenticateWorkspaceMcpTokenOutcome =
  | {
      kind: "ok";
      tokenId: string;
      workspaceId: string;
      scopes: WorkspaceMcpTokenScopes;
      lastUsedAt: string | null;
    }
  | { kind: "invalid" }
  | { kind: "unconfigured" };

type TokenLookupRow = {
  id: string;
  workspaceId: string;
  secretEnc: string;
  scopesJson: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  workspaceDeletedAt: string | null;
};

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function tokenFingerprint(token: string): Promise<string> {
  const hex = await hashToken(token);
  return `sha256:${hex.slice(0, 12)}`;
}

function validateLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    throw new Error("workspace MCP token label must be 1..64 characters");
  }
  return trimmed;
}

/** Normalize legacy `["read"]` to `mcp:read` and keep only known scopes. */
function normalizeScopes(scopes: readonly unknown[]): string[] | null {
  if (scopes.length === 0) return null;
  const normalized: string[] = [];
  for (const scope of scopes) {
    if (typeof scope !== "string") return null;
    const mapped = scope === "read" ? "mcp:read" : scope;
    if (!ALLOWED_SCOPES.has(mapped)) return null;
    if (!normalized.includes(mapped)) normalized.push(mapped);
  }
  return normalized.length === 0 ? null : normalized;
}

function parseScopes(scopesJson: string): WorkspaceMcpTokenScopes | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(scopesJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return normalizeScopes(parsed);
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/**
 * Mint one workspace MCP bearer token: encrypt under the row-bound AAD,
 * conditionally insert only while fewer than ten active rows exist in the
 * workspace, and return the plaintext secret exactly once. A missing or
 * malformed master key yields `unconfigured` without writing.
 */
export async function mintWorkspaceMcpToken(
  db: D1Like,
  input: MintWorkspaceMcpTokenInput,
): Promise<MintWorkspaceMcpTokenOutcome> {
  const label = validateLabel(input.label);
  const scopes = input.scopes === undefined ? [...DEFAULT_SCOPES] : normalizeScopes(input.scopes);
  if (scopes === null) {
    throw new Error("workspace MCP token scopes must be mcp:read and/or mcp:write");
  }
  const scopesJson = JSON.stringify(scopes);
  const id = crypto.randomUUID();
  const secret = `${TOKEN_PREFIX}${base64urlEncode(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)))}`;
  const tokenHash = await hashToken(secret);
  const fingerprint = await tokenFingerprint(secret);
  let secretEnc: string;
  try {
    secretEnc = await createSecretbox(input.masterKey).encryptSecret(secret, `${AAD_PREFIX}${id}`);
  } catch (err) {
    if (err instanceof SecretboxKeyError) return { kind: "unconfigured" };
    throw err;
  }
  const results = await db.batch([
    db
      .prepare(TOKEN_INSERT_SQL)
      .bind(
        id,
        input.workspaceId,
        label,
        secretEnc,
        tokenHash,
        fingerprint,
        scopesJson,
        input.createdBy,
        input.now,
        input.workspaceId,
        MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE,
      ),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) return { kind: "limit_reached" };
  return {
    kind: "ok",
    token: {
      id,
      label,
      fingerprint,
      scopesJson,
      createdBy: input.createdBy,
      createdAt: input.now,
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    },
    secret,
  };
}

/** List up to 100 metadata rows for one workspace active first, then newest. */
export async function listWorkspaceMcpTokens(
  db: D1Like,
  workspaceId: string,
): Promise<WorkspaceMcpTokenMetadata[]> {
  const { results } = await db
    .prepare(
      `SELECT ${METADATA_COLUMNS}
         FROM workspace_mcp_tokens
        WHERE workspace_id = ?1
        ORDER BY (revoked_at IS NOT NULL) ASC, created_at DESC, rowid DESC
        LIMIT ?2`,
    )
    .bind(workspaceId, WORKSPACE_MCP_TOKEN_LIST_LIMIT)
    .all<WorkspaceMcpTokenMetadata>();
  return results;
}

/**
 * Revoke one active token scoped to its workspace; missing, already-revoked
 * and foreign-workspace ids all return not_found without writes.
 */
export async function revokeWorkspaceMcpToken(
  db: D1Like,
  input: { workspaceId: string; id: string; revokedBy: string; now: string },
): Promise<RevokeWorkspaceMcpTokenOutcome> {
  const existing = await db
    .prepare(
      `SELECT ${METADATA_COLUMNS}
         FROM workspace_mcp_tokens
        WHERE id = ?1 AND workspace_id = ?2 AND revoked_at IS NULL`,
    )
    .bind(input.id, input.workspaceId)
    .first<WorkspaceMcpTokenMetadata>();
  if (existing === null) return { kind: "not_found" };
  const result = await db
    .prepare(REVOKE_UPDATE_SQL)
    .bind(input.now, input.revokedBy, input.id, input.workspaceId)
    .run();
  if ((result.meta.changes ?? 0) === 0) return { kind: "not_found" };
  return {
    kind: "ok",
    token: { ...existing, revokedAt: input.now, revokedBy: input.revokedBy },
  };
}

function shouldTouchLastUsed(lastUsedAt: string | null, now: string): boolean {
  const nowMs = Date.parse(now);
  const previousMs = lastUsedAt === null ? Number.NaN : Date.parse(lastUsedAt);
  return (
    lastUsedAt === null ||
    Number.isNaN(previousMs) ||
    Number.isNaN(nowMs) ||
    nowMs - previousMs >= LAST_USED_THROTTLE_MS
  );
}

async function writeLastUsedBestEffort(db: D1Like, tokenId: string, now: string): Promise<void> {
  try {
    await db.prepare(TOUCH_LAST_USED_SQL).bind(now, tokenId).run();
  } catch {
    // Best-effort touch: callers keep succeeding if the write fails.
  }
}

/**
 * Refresh one token's `last_used_at` under the same 60-second throttle as
 * authentication. Never throws on a failing write.
 */
export async function touchWorkspaceMcpTokenLastUsed(
  db: D1Like,
  input: { tokenId: string; now: string; lastUsedAt: string | null },
): Promise<void> {
  if (!shouldTouchLastUsed(input.lastUsedAt, input.now)) return;
  await writeLastUsedBestEffort(db, input.tokenId, input.now);
}

/**
 * Authenticate one bearer token: hash lookup, active check, row-bound decrypt,
 * constant-time plaintext compare, and scope check. `last_used_at` is refreshed
 * best-effort at most once per 60 seconds without blocking the read; pass
 * `touchLastUsed: false` to defer that refresh to the caller.
 */
export async function authenticateWorkspaceMcpToken(
  db: D1Like,
  input: { token: string; masterKey?: string; now: string; touchLastUsed?: boolean },
): Promise<AuthenticateWorkspaceMcpTokenOutcome> {
  try {
    await validateSecretboxKey(input.masterKey);
  } catch (err) {
    if (err instanceof SecretboxKeyError) return { kind: "unconfigured" };
    throw err;
  }
  const tokenHash = await hashToken(input.token);
  const row = await db.prepare(LOOKUP_SQL).bind(tokenHash).first<TokenLookupRow>();
  if (row === null || row.revokedAt !== null || row.workspaceDeletedAt !== null) {
    return { kind: "invalid" };
  }
  let decrypted: string;
  try {
    decrypted = await createSecretbox(input.masterKey).decryptSecret(
      row.secretEnc,
      `${AAD_PREFIX}${row.id}`,
    );
  } catch (err) {
    if (err instanceof SecretboxKeyError) return { kind: "unconfigured" };
    return { kind: "invalid" };
  }
  if (!constantTimeEqual(decrypted, input.token)) return { kind: "invalid" };
  const scopes = parseScopes(row.scopesJson);
  if (scopes === null) return { kind: "invalid" };

  let lastUsedAt = row.lastUsedAt;
  if (input.touchLastUsed !== false && shouldTouchLastUsed(row.lastUsedAt, input.now)) {
    lastUsedAt = input.now;
    await writeLastUsedBestEffort(db, row.id, input.now);
  }
  return {
    kind: "ok",
    tokenId: row.id,
    workspaceId: row.workspaceId,
    scopes,
    lastUsedAt,
  };
}
