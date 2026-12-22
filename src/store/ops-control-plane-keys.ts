import { createSecretbox, SecretboxKeyError, validateSecretboxKey } from "../dashboard/secretbox";
import { base64urlEncode } from "../dashboard/session";
import type { D1Like } from "./types";

/** Maximum number of simultaneously active Ops control-plane credentials. */
export const MAX_ACTIVE_OPS_KEYS = 5;

/** Maximum number of Ops control-plane key metadata rows returned by one listing. */
export const OPS_KEY_LIST_LIMIT = 100;

const SECRET_BYTES = 32;
const AAD_PREFIX = "ops_control_plane_keys.secret_enc:";
const METADATA_COLUMNS = `id, label, fingerprint,
  created_by AS createdBy, created_at AS createdAt,
  revoked_at AS revokedAt, revoked_by AS revokedBy`;
const KEY_INSERT_SQL = `
  INSERT INTO ops_control_plane_keys
    (id, label, secret_enc, fingerprint, created_by, created_at, revoked_at, revoked_by)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL
   WHERE (SELECT COUNT(*) FROM ops_control_plane_keys WHERE revoked_at IS NULL) < ?7`;
const CREATE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'ops_control_plane_key.create', 'ops_control_plane_key', ?3, ?4, ?5
   WHERE EXISTS (SELECT 1 FROM ops_control_plane_keys WHERE id = ?3)`;
const REVOKE_UPDATE_SQL = `
  UPDATE ops_control_plane_keys
     SET revoked_at = ?1, revoked_by = ?2
   WHERE id = ?3 AND revoked_at IS NULL`;
const REVOKE_AUDIT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, 'ops_control_plane_key.revoke', 'ops_control_plane_key', ?3, ?4, ?5
   WHERE EXISTS (
     SELECT 1 FROM ops_control_plane_keys
      WHERE id = ?3 AND revoked_at IS NULL
   )`;

/** Metadata for one stored Ops credential; ciphertext is deliberately absent. */
export type OpsControlPlaneKeyMetadata = {
  id: string;
  label: string;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
};

export type MintOpsControlPlaneKeyInput = {
  label: string;
  createdBy: string;
  now: string;
  masterKey?: string;
};

export type MintOpsControlPlaneKeyOutcome =
  | { kind: "ok"; key: OpsControlPlaneKeyMetadata; secret: string }
  | { kind: "limit_reached" };

export type RevokeOpsControlPlaneKeyOutcome =
  | { kind: "ok"; key: OpsControlPlaneKeyMetadata }
  | { kind: "not_found" };

export type LoadActiveOpsControlPlaneSecretsOutcome =
  | { kind: "ok"; secrets: string[] }
  | { kind: "unconfigured" }
  | { kind: "unavailable" };

async function secretFingerprint(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex.slice(0, 12)}`;
}

function validateLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    throw new Error("ops control plane key label must be 1..64 characters");
  }
  return trimmed;
}

/**
 * Mint one Ops control-plane credential: encrypt under the row-bound AAD,
 * conditionally insert only while fewer than five active rows exist, and
 * append the metadata-only audit row in the same `db.batch` transaction.
 * The plaintext secret is returned once and never stored or logged.
 */
export async function mintOpsControlPlaneKey(
  db: D1Like,
  input: MintOpsControlPlaneKeyInput,
): Promise<MintOpsControlPlaneKeyOutcome> {
  const label = validateLabel(input.label);
  const id = crypto.randomUUID();
  const secret = base64urlEncode(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
  const fingerprint = await secretFingerprint(secret);
  const secretEnc = await createSecretbox(input.masterKey).encryptSecret(secret, `${AAD_PREFIX}${id}`);
  const detail = JSON.stringify({ label, fingerprint });
  const results = await db.batch([
    db
      .prepare(KEY_INSERT_SQL)
      .bind(id, label, secretEnc, fingerprint, input.createdBy, input.now, MAX_ACTIVE_OPS_KEYS),
    db
      .prepare(CREATE_AUDIT_SQL)
      .bind(crypto.randomUUID(), input.createdBy, id, detail, input.now),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) return { kind: "limit_reached" };
  return {
    kind: "ok",
    key: {
      id,
      label,
      fingerprint,
      createdBy: input.createdBy,
      createdAt: input.now,
      revokedAt: null,
      revokedBy: null,
    },
    secret,
  };
}

/** List up to 100 key metadata rows active first, then newest; ciphertext never leaves the table. */
export async function listOpsControlPlaneKeys(db: D1Like): Promise<OpsControlPlaneKeyMetadata[]> {
  const { results } = await db
    .prepare(
      `SELECT ${METADATA_COLUMNS}
         FROM ops_control_plane_keys
        ORDER BY (revoked_at IS NOT NULL) ASC, created_at DESC, rowid DESC
        LIMIT ?1`,
    )
    .bind(OPS_KEY_LIST_LIMIT)
    .all<OpsControlPlaneKeyMetadata>();
  return results;
}

/**
 * Revoke one active key and append its metadata-only audit row in one
 * `db.batch`; already-revoked or missing ids return not_found without writes.
 */
export async function revokeOpsControlPlaneKey(
  db: D1Like,
  input: { id: string; revokedBy: string; now: string },
): Promise<RevokeOpsControlPlaneKeyOutcome> {
  const existing = await db
    .prepare(
      `SELECT ${METADATA_COLUMNS}
         FROM ops_control_plane_keys
        WHERE id = ?1 AND revoked_at IS NULL`,
    )
    .bind(input.id)
    .first<OpsControlPlaneKeyMetadata>();
  if (existing === null) return { kind: "not_found" };
  const detail = JSON.stringify({ label: existing.label, fingerprint: existing.fingerprint });
  const results = await db.batch([
    db
      .prepare(REVOKE_AUDIT_SQL)
      .bind(crypto.randomUUID(), input.revokedBy, input.id, detail, input.now),
    db.prepare(REVOKE_UPDATE_SQL).bind(input.now, input.revokedBy, input.id),
  ]);
  if ((results[1]?.meta.changes ?? 0) === 0) return { kind: "not_found" };
  return {
    kind: "ok",
    key: { ...existing, revokedAt: input.now, revokedBy: input.revokedBy },
  };
}

/**
 * Resolve every active credential for the Ops consumer, at most five rows.
 * A missing/malformed master key or zero active rows is `unconfigured`;
 * corrupt/tampered ciphertext (including an unknown keyId), decrypt failure
 * or DB failure is `unavailable`.
 */
export async function loadActiveOpsControlPlaneSecrets(
  db: D1Like,
  masterKey: string | undefined,
): Promise<LoadActiveOpsControlPlaneSecretsOutcome> {
  let rows: Array<{ id: string; secret_enc: string }>;
  try {
    const result = await db
      .prepare(
        `SELECT id, secret_enc
           FROM ops_control_plane_keys
          WHERE revoked_at IS NULL
          ORDER BY created_at DESC
          LIMIT ?1`,
      )
      .bind(MAX_ACTIVE_OPS_KEYS)
      .all<{ id: string; secret_enc: string }>();
    rows = result.results;
  } catch {
    return { kind: "unavailable" };
  }
  if (rows.length === 0) return { kind: "unconfigured" };
  try {
    await validateSecretboxKey(masterKey);
  } catch (err) {
    if (err instanceof SecretboxKeyError) return { kind: "unconfigured" };
    return { kind: "unavailable" };
  }
  const box = createSecretbox(masterKey);
  const secrets: string[] = [];
  for (const row of rows) {
    try {
      secrets.push(await box.decryptSecret(row.secret_enc, `${AAD_PREFIX}${row.id}`));
    } catch {
      return { kind: "unavailable" };
    }
  }
  return { kind: "ok", secrets };
}
