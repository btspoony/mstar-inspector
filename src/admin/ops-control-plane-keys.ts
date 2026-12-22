import { SecretboxKeyError } from "../dashboard/secretbox";
import {
  listOpsControlPlaneKeys,
  mintOpsControlPlaneKey,
  revokeOpsControlPlaneKey,
  type OpsControlPlaneKeyMetadata,
} from "../store/ops-control-plane-keys";
import type { D1Like } from "../store/types";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABEL_MAX_LENGTH = 64;

export type ParseOpsKeyLabel = { ok: true; label: string } | { ok: false; error: string };

/** Validate the POST body shape before any store or encryption work. */
export function parseOpsKeyLabel(body: unknown): ParseOpsKeyLabel {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "invalid ops key: body must be a JSON object with a label" };
  }
  if (!("label" in body)) {
    return { ok: false, error: "invalid ops key: label must be a string" };
  }
  const label = body.label;
  if (typeof label !== "string") {
    return { ok: false, error: "invalid ops key: label must be a string" };
  }
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > LABEL_MAX_LENGTH) {
    return { ok: false, error: `invalid ops key: label must be 1..${LABEL_MAX_LENGTH} characters` };
  }
  return { ok: true, label: trimmed };
}

/** True only for a UUID-shaped key id; unknown ids still answer 404. */
export function isOpsKeyId(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export type CreateOpsKeyOutcome =
  | { kind: "ok"; key: OpsControlPlaneKeyMetadata; secret: string }
  | { kind: "limit_reached" }
  | { kind: "unconfigured" };

/** Mint one credential through the store; a bad master key maps to unconfigured. */
export async function createOpsKey(
  db: D1Like,
  input: { label: string; createdBy: string; now: string; masterKey: string | undefined },
): Promise<CreateOpsKeyOutcome> {
  try {
    const outcome = await mintOpsControlPlaneKey(db, input);
    return outcome.kind === "ok"
      ? { kind: "ok", key: outcome.key, secret: outcome.secret }
      : { kind: "limit_reached" };
  } catch (error) {
    if (error instanceof SecretboxKeyError) return { kind: "unconfigured" };
    throw error;
  }
}

/** List metadata only: the store projection has no ciphertext column. */
export function listOpsKeys(db: D1Like): Promise<OpsControlPlaneKeyMetadata[]> {
  return listOpsControlPlaneKeys(db);
}

export type RevokeOpsKeyOutcome =
  | { kind: "ok"; revokedAt: string }
  | { kind: "not_found" };

/** Revoke one active credential and append its audit row in one batch. */
export async function revokeOpsKey(
  db: D1Like,
  input: { id: string; revokedBy: string; now: string },
): Promise<RevokeOpsKeyOutcome> {
  const outcome = await revokeOpsControlPlaneKey(db, input);
  if (outcome.kind === "not_found") return { kind: "not_found" };
  return { kind: "ok", revokedAt: outcome.key.revokedAt ?? input.now };
}
