/**
 * Shared Top-Up pack commands for the operator Admin routes and the signed Ops
 * control plane. Every accepted write appends exactly one `platform_audit_events`
 * row in the same batch; the pack's price is Gateway-owned and never accepted
 * from these bodies.
 */
import type { DashboardD1 } from "../dashboard/users";
import {
  createTopupPack,
  readTopupPack,
  TopupPackConflictError,
  updateTopupPack,
  type BillingTopupPack,
  type UpdateBillingTopupPackInput,
} from "../store/billing-topup-packs";

const PACK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const NAME_MAX = 120;
const MAX_QUANTITY_LIMIT = 100;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unknownKeys(fields: Record<string, unknown>, allowed: readonly string[]): string | null {
  const extra = Object.keys(fields).filter((key) => !allowed.includes(key));
  return extra.length === 0 ? null : `unknown field(s): ${extra.sort().join(", ")}`;
}

function validPackId(value: unknown): string | null {
  return typeof value === "string" && PACK_ID_PATTERN.test(value) ? value : null;
}

function validName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > NAME_MAX ? null : trimmed;
}

function validCreditMicros(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function validMaxQuantity(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_QUANTITY_LIMIT
    ? value
    : null;
}

function validSortOrder(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function validActive(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function parsePatchFields(
  fields: Record<string, unknown>,
): Parsed<UpdateBillingTopupPackInput> {
  const patch: UpdateBillingTopupPackInput = {};
  if ("name" in fields) {
    const name = validName(fields.name);
    if (name === null) return { ok: false, error: `name must be 1-${NAME_MAX} characters` };
    patch.name = name;
  }
  if ("creditMicros" in fields) {
    const creditMicros = validCreditMicros(fields.creditMicros);
    if (creditMicros === null) {
      return { ok: false, error: "creditMicros must be a positive safe integer" };
    }
    patch.creditMicros = creditMicros;
  }
  if ("maxQuantity" in fields) {
    const maxQuantity = validMaxQuantity(fields.maxQuantity);
    if (maxQuantity === null) {
      return { ok: false, error: `maxQuantity must be a whole number in 1..${MAX_QUANTITY_LIMIT}` };
    }
    patch.maxQuantity = maxQuantity;
  }
  if ("sortOrder" in fields) {
    const sortOrder = validSortOrder(fields.sortOrder);
    if (sortOrder === null) return { ok: false, error: "sortOrder must be a safe integer" };
    patch.sortOrder = sortOrder;
  }
  if ("active" in fields) {
    const active = validActive(fields.active);
    if (active === null) return { ok: false, error: "active must be a boolean" };
    patch.active = active;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "patch must carry at least one of name, creditMicros, maxQuantity, sortOrder, active" };
  }
  return { ok: true, value: patch };
}

type CreateFields = {
  id: string;
  name: string;
  creditMicros: number;
  maxQuantity: number;
  sortOrder?: number;
  active?: boolean;
};

function parseCreatePack(body: unknown): Parsed<CreateFields> {
  const fields = recordOf(body);
  if (fields === null) return { ok: false, error: "body must be a JSON object" };
  const extra = unknownKeys(fields, ["id", "name", "creditMicros", "maxQuantity", "sortOrder", "active"]);
  if (extra !== null) return { ok: false, error: extra };
  const id = validPackId(fields.id);
  if (id === null) return { ok: false, error: "id must match ^[a-z0-9][a-z0-9_-]{0,63}$" };
  const name = validName(fields.name);
  if (name === null) return { ok: false, error: `name must be 1-${NAME_MAX} characters` };
  const creditMicros = validCreditMicros(fields.creditMicros);
  if (creditMicros === null) return { ok: false, error: "creditMicros must be a positive safe integer" };
  const maxQuantity = validMaxQuantity(fields.maxQuantity);
  if (maxQuantity === null) {
    return { ok: false, error: `maxQuantity must be a whole number in 1..${MAX_QUANTITY_LIMIT}` };
  }
  let sortOrder: number | undefined;
  if ("sortOrder" in fields) {
    const parsed = validSortOrder(fields.sortOrder);
    if (parsed === null) return { ok: false, error: "sortOrder must be a safe integer" };
    sortOrder = parsed;
  }
  let active: boolean | undefined;
  if ("active" in fields) {
    const parsed = validActive(fields.active);
    if (parsed === null) return { ok: false, error: "active must be a boolean" };
    active = parsed;
  }
  return { ok: true, value: { id, name, creditMicros, maxQuantity, sortOrder, active } };
}

function parsePatchBody(body: unknown): Parsed<UpdateBillingTopupPackInput> {
  const fields = recordOf(body);
  if (fields === null) return { ok: false, error: "body must be a JSON object" };
  const extra = unknownKeys(fields, ["name", "creditMicros", "maxQuantity", "sortOrder", "active"]);
  if (extra !== null) return { ok: false, error: extra };
  return parsePatchFields(fields);
}

export type TopupPackCommandResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; error: string };

function isUniqueConstraint(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

/** `POST /api/topup-packs`: create one pack, audited as `topup_pack.create`. */
export async function runTopupPackCreate(
  db: DashboardD1,
  body: unknown,
  actorLogin: string,
  nowIso: string,
): Promise<TopupPackCommandResult<BillingTopupPack>> {
  const parsed = parseCreatePack(body);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  try {
    const pack = await createTopupPack(db, parsed.value, nowIso, actorLogin);
    return { ok: true, value: pack };
  } catch (err) {
    if (isUniqueConstraint(err)) {
      return { ok: false, status: 409, error: `pack ${JSON.stringify(parsed.value.id)} already exists` };
    }
    throw err;
  }
}

/** `PATCH /api/topup-packs/:id`: update allowed fields only, audited as `topup_pack.update`. */
export async function runTopupPackUpdate(
  db: DashboardD1,
  packId: string,
  body: unknown,
  actorLogin: string,
  nowIso: string,
): Promise<TopupPackCommandResult<BillingTopupPack>> {
  const parsed = parsePatchBody(body);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  try {
    const pack = await updateTopupPack(db, packId, parsed.value, nowIso, actorLogin);
    if (pack === null) {
      return { ok: false, status: 404, error: `pack ${JSON.stringify(packId)} not found` };
    }
    return { ok: true, value: pack };
  } catch (err) {
    if (err instanceof TopupPackConflictError) {
      return { ok: false, status: 409, error: err.message };
    }
    throw err;
  }
}

export type TopupPackUpsertOutcome = {
  created: boolean;
  pack: BillingTopupPack;
};

/** `POST /api/ops/commercial/topup-packs`: create or update by `id`. */
export async function runTopupPackUpsert(
  db: DashboardD1,
  body: unknown,
  actorLogin: string,
  nowIso: string,
): Promise<TopupPackCommandResult<TopupPackUpsertOutcome>> {
  const fields = recordOf(body);
  if (fields === null) return { ok: false, status: 400, error: "body must be a JSON object" };
  const extra = unknownKeys(fields, ["id", "name", "creditMicros", "maxQuantity", "sortOrder", "active"]);
  if (extra !== null) return { ok: false, status: 400, error: extra };
  const id = validPackId(fields.id);
  if (id === null) return { ok: false, status: 400, error: "id must match ^[a-z0-9][a-z0-9_-]{0,63}$" };
  const mutable = { ...fields };
  delete mutable.id;
  const existing = await readTopupPack(db, id);
  if (existing === null) {
    const parsed = parseCreatePack(fields);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
    try {
      const pack = await createTopupPack(db, parsed.value, nowIso, actorLogin);
      return { ok: true, value: { created: true, pack } };
    } catch (err) {
      if (isUniqueConstraint(err)) {
        return { ok: false, status: 409, error: `pack ${JSON.stringify(id)} already exists` };
      }
      throw err;
    }
  }
  const parsed = parsePatchFields(mutable);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  try {
    const pack = await updateTopupPack(db, id, parsed.value, nowIso, actorLogin);
    if (pack === null) return { ok: false, status: 404, error: `pack ${JSON.stringify(id)} not found` };
    return { ok: true, value: { created: false, pack } };
  } catch (err) {
    if (err instanceof TopupPackConflictError) {
      return { ok: false, status: 409, error: err.message };
    }
    throw err;
  }
}
