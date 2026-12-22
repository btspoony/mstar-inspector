/**
 * Runtime Top-Up pack definitions, immutable price/Credit snapshots and quotes.
 *
 * Pack definitions live in D1 and are operator-owned; prices arrive only via
 * Wire 1 and freeze into `billing_topup_catalog_versions`, which is immutable
 * by trigger. A pack's quote resolves the newest covering snapshot at an
 * instant and omits inactive packs or snapshots whose price is NULL.
 */
import { normalizeRfc3339 } from "../contracts/rfc3339";
import type { D1Like } from "./types";

export type BillingTopupPack = {
  id: string;
  name: string;
  creditMicros: number;
  maxQuantity: number;
  sortOrder: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export type BillingTopupCatalogVersion = {
  id: string;
  packId: string;
  effectiveFrom: string;
  /** NULL means the pack is not sellable at this snapshot, never free. */
  priceCents: number | null;
  creditMicros: number;
  maxQuantity: number;
  createdAt: string;
};

export type BillingTopupPackQuote = {
  packId: string;
  name: string;
  priceCents: number;
  creditMicros: number;
  maxQuantity: number;
  sortOrder: number;
  packVersionId: string;
};

export type CreateBillingTopupPackInput = {
  id: string;
  name: string;
  creditMicros: number;
  maxQuantity: number;
  sortOrder?: number;
  active?: boolean;
};

export type UpdateBillingTopupPackInput = {
  name?: string;
  creditMicros?: number;
  maxQuantity?: number;
  sortOrder?: number;
  active?: boolean;
};

type PackRow = {
  id: string;
  name: string;
  credit_micros: number;
  max_quantity: number;
  sort_order: number;
  active: number;
  created_at: string;
  updated_at: string;
};

type VersionRow = {
  id: string;
  pack_id: string;
  effective_from: string;
  price_cents: number | null;
  credit_micros: number;
  max_quantity: number;
  created_at: string;
};

type QuoteRow = {
  pack_id: string;
  name: string;
  pack_version_id: string;
  price_cents: number;
  credit_micros: number;
  max_quantity: number;
  sort_order: number;
};

const PACK_COLUMNS = `id, name, credit_micros, max_quantity, sort_order, active, created_at, updated_at`;
const VERSION_COLUMNS = `id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at`;

function packFromRow(row: PackRow): BillingTopupPack {
  return {
    id: row.id,
    name: row.name,
    creditMicros: row.credit_micros,
    maxQuantity: row.max_quantity,
    sortOrder: row.sort_order,
    active: row.active !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function versionFromRow(row: VersionRow): BillingTopupCatalogVersion {
  return {
    id: row.id,
    packId: row.pack_id,
    effectiveFrom: row.effective_from,
    priceCents: row.price_cents,
    creditMicros: row.credit_micros,
    maxQuantity: row.max_quantity,
    createdAt: row.created_at,
  };
}

function instantOrThrow(at: string): string {
  const instant = normalizeRfc3339(at);
  if (instant === undefined) {
    throw new Error(`billing top-up catalog needs an RFC3339 instant, got '${at}'`);
  }
  return instant;
}

export async function readTopupPack(
  db: D1Like,
  packId: string,
): Promise<BillingTopupPack | null> {
  const row = await db
    .prepare(`SELECT ${PACK_COLUMNS} FROM billing_topup_packs WHERE id = ?1`)
    .bind(packId)
    .first<PackRow>();
  return row === null ? null : packFromRow(row);
}

export async function listTopupPacks(db: D1Like): Promise<BillingTopupPack[]> {
  const rows = await db
    .prepare(`SELECT ${PACK_COLUMNS} FROM billing_topup_packs ORDER BY sort_order ASC, id ASC`)
    .all<PackRow>();
  return rows.results.map(packFromRow);
}

export async function readTopupCatalogVersion(
  db: D1Like,
  versionId: string,
): Promise<BillingTopupCatalogVersion | null> {
  const row = await db
    .prepare(`SELECT ${VERSION_COLUMNS} FROM billing_topup_catalog_versions WHERE id = ?1`)
    .bind(versionId)
    .first<VersionRow>();
  return row === null ? null : versionFromRow(row);
}

export async function listTopupCatalogVersions(
  db: D1Like,
): Promise<BillingTopupCatalogVersion[]> {
  const rows = await db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM billing_topup_catalog_versions
        ORDER BY pack_id ASC, effective_from ASC`,
    )
    .all<VersionRow>();
  return rows.results.map(versionFromRow);
}

/** The newest snapshot for `packId` at or before `instant`, or null. */
export async function coveringTopupCatalogVersion(
  db: D1Like,
  packId: string,
  instant: string,
): Promise<BillingTopupCatalogVersion | null> {
  const row = await db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM billing_topup_catalog_versions
        WHERE pack_id = ?1 AND effective_from <= ?2
        ORDER BY effective_from DESC LIMIT 1`,
    )
    .bind(packId, instant)
    .first<VersionRow>();
  return row === null ? null : versionFromRow(row);
}

/** The newest snapshot for `packId` regardless of instant, or null. */
async function latestTopupCatalogVersion(
  db: D1Like,
  packId: string,
): Promise<BillingTopupCatalogVersion | null> {
  const row = await db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM billing_topup_catalog_versions
        WHERE pack_id = ?1
        ORDER BY effective_from DESC LIMIT 1`,
    )
    .bind(packId)
    .first<VersionRow>();
  return row === null ? null : versionFromRow(row);
}

/** The active priced packs in display order at `at`. */
export async function quoteTopupPacks(
  db: D1Like,
  at: string,
): Promise<BillingTopupPackQuote[]> {
  const instant = instantOrThrow(at);
  const rows = await db
    .prepare(
      `SELECT p.id AS pack_id, p.name AS name, v.id AS pack_version_id,
              v.price_cents AS price_cents, v.credit_micros AS credit_micros,
              v.max_quantity AS max_quantity, p.sort_order AS sort_order
         FROM billing_topup_packs p
         JOIN billing_topup_catalog_versions v
           ON v.id = (
             SELECT v2.id FROM billing_topup_catalog_versions v2
              WHERE v2.pack_id = p.id AND v2.effective_from <= ?1
              ORDER BY v2.effective_from DESC LIMIT 1
           )
        WHERE p.active = 1 AND v.price_cents IS NOT NULL
        ORDER BY p.sort_order ASC, p.id ASC`,
    )
    .bind(instant)
    .all<QuoteRow>();
  return rows.results.map((row) => ({
    packId: row.pack_id,
    name: row.name,
    priceCents: row.price_cents,
    creditMicros: row.credit_micros,
    maxQuantity: row.max_quantity,
    sortOrder: row.sort_order,
    packVersionId: row.pack_version_id,
  }));
}

/** The one active priced pack a checkout may start at `at`, or null. */
export async function quoteTopupPack(
  db: D1Like,
  packId: string,
  at: string,
): Promise<BillingTopupPackQuote | null> {
  const instant = instantOrThrow(at);
  const pack = await readTopupPack(db, packId);
  if (pack === null || !pack.active) return null;
  const version = await coveringTopupCatalogVersion(db, packId, instant);
  if (version === null || version.priceCents === null) return null;
  return {
    packId: pack.id,
    name: pack.name,
    priceCents: version.priceCents,
    creditMicros: version.creditMicros,
    maxQuantity: version.maxQuantity,
    sortOrder: pack.sortOrder,
    packVersionId: version.id,
  };
}

/** A pack update lost a race against a concurrent writer or snapshot conflict. */
export class TopupPackConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TopupPackConflictError";
  }
}

const AUDIT_INSERT_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  VALUES (?1, ?2, ?3, 'topup_pack', ?4, ?5, ?6)`;

/** Update-path audit insert: skipped when the preceding pack UPDATE changed zero rows. */
const AUDIT_INSERT_IF_UPDATED_SQL = `
  INSERT INTO platform_audit_events
    (id, actor_login, action, target_type, target_id, detail_json, created_at)
  SELECT ?1, ?2, ?3, 'topup_pack', ?4, ?5, ?6
  WHERE changes() > 0`;

function packAuditDetail(
  before: BillingTopupPack | null,
  after: BillingTopupPack,
): string {
  const snapshot = (pack: BillingTopupPack) => ({
    id: pack.id,
    name: pack.name,
    creditMicros: pack.creditMicros,
    maxQuantity: pack.maxQuantity,
    sortOrder: pack.sortOrder,
    active: pack.active,
  });
  return JSON.stringify({ before: before === null ? null : snapshot(before), after: snapshot(after) });
}

export async function createTopupPack(
  db: D1Like,
  input: CreateBillingTopupPackInput,
  nowIso: string,
  auditActor: string,
): Promise<BillingTopupPack> {
  const sortOrder = input.sortOrder ?? 0;
  const active = input.active ?? true;
  const pack: BillingTopupPack = {
    id: input.id,
    name: input.name,
    creditMicros: input.creditMicros,
    maxQuantity: input.maxQuantity,
    sortOrder,
    active,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const statements = [
    db
      .prepare(
        `INSERT INTO billing_topup_packs (
           id, name, credit_micros, max_quantity, sort_order, active, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .bind(
        input.id,
        input.name,
        input.creditMicros,
        input.maxQuantity,
        sortOrder,
        active ? 1 : 0,
        nowIso,
        nowIso,
      ),
    db
      .prepare(AUDIT_INSERT_SQL)
      .bind(
        crypto.randomUUID(),
        auditActor,
        "topup_pack.create",
        input.id,
        packAuditDetail(null, pack),
        nowIso,
      ),
  ];
  await db.batch(statements);
  return pack;
}

/**
 * Update a pack definition. When `creditMicros` or `maxQuantity` changes and
 * the newest snapshot is priced, a new immutable snapshot is appended at the
 * prior price; a NULL-priced (inactive) snapshot freezes no new terms.
 */
export async function updateTopupPack(
  db: D1Like,
  packId: string,
  patch: UpdateBillingTopupPackInput,
  nowIso: string,
  auditActor: string,
): Promise<BillingTopupPack | null> {
  const existing = await readTopupPack(db, packId);
  if (existing === null) return null;
  if (existing.updatedAt === nowIso) {
    throw new TopupPackConflictError(
      `pack ${JSON.stringify(packId)} was already written at ${nowIso}`,
    );
  }
  const next = {
    name: patch.name ?? existing.name,
    creditMicros: patch.creditMicros ?? existing.creditMicros,
    maxQuantity: patch.maxQuantity ?? existing.maxQuantity,
    sortOrder: patch.sortOrder ?? existing.sortOrder,
    active: patch.active ?? existing.active,
  };
  const statements = [
    db
      .prepare(
        `UPDATE billing_topup_packs
            SET name = ?8, credit_micros = ?9, max_quantity = ?10, sort_order = ?11,
                active = ?12, updated_at = ?13
          WHERE id = ?1
            AND updated_at = ?2
            AND name = ?3
            AND credit_micros = ?4
            AND max_quantity = ?5
            AND sort_order = ?6
            AND active = ?7
            AND updated_at <> ?13`,
      )
      .bind(
        packId,
        existing.updatedAt,
        existing.name,
        existing.creditMicros,
        existing.maxQuantity,
        existing.sortOrder,
        existing.active ? 1 : 0,
        next.name,
        next.creditMicros,
        next.maxQuantity,
        next.sortOrder,
        next.active ? 1 : 0,
        nowIso,
      ),
  ];
  const termsChanged =
    next.creditMicros !== existing.creditMicros || next.maxQuantity !== existing.maxQuantity;
  if (termsChanged) {
    const latest = await latestTopupCatalogVersion(db, packId);
    if (latest !== null && latest.priceCents !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO billing_topup_catalog_versions (
               id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
             )
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
             WHERE changes() > 0`,
          )
          .bind(
            `${packId}:${nowIso}`,
            packId,
            nowIso,
            latest.priceCents,
            next.creditMicros,
            next.maxQuantity,
            nowIso,
          ),
      );
    }
  }
  const updated: BillingTopupPack = {
    id: packId,
    name: next.name,
    creditMicros: next.creditMicros,
    maxQuantity: next.maxQuantity,
    sortOrder: next.sortOrder,
    active: next.active,
    createdAt: existing.createdAt,
    updatedAt: nowIso,
  };
  statements.push(
    db
      .prepare(AUDIT_INSERT_IF_UPDATED_SQL)
      .bind(
        crypto.randomUUID(),
        auditActor,
        "topup_pack.update",
        packId,
        packAuditDetail(existing, updated),
        nowIso,
      ),
  );
  let results;
  try {
    results = await db.batch(statements);
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
      throw new TopupPackConflictError(`pack ${JSON.stringify(packId)} snapshot already exists at ${nowIso}`);
    }
    throw err;
  }
  if ((results[0]?.meta.changes ?? 0) === 0) {
    throw new TopupPackConflictError(`pack ${JSON.stringify(packId)} was updated concurrently`);
  }
  return updated;
}

/** Server-side grant amount: `creditMicros × quantity` with exact BigInt arithmetic. */
export function computeTopupGrantMicros(creditMicros: number, quantity: number): number {
  if (!Number.isSafeInteger(creditMicros) || creditMicros <= 0) {
    throw new Error(`creditMicros must be a positive safe integer, got ${creditMicros}`);
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new Error(`quantity must be a positive safe integer, got ${quantity}`);
  }
  const micros = BigInt(creditMicros) * BigInt(quantity);
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Top-Up grant ${micros} exceeds the safe integer range`);
  }
  return Number(micros);
}

/**
 * The micro-Credits a refund revokes from one Top-Up lot:
 * `ceil(remainingMicros × deltaCents ÷ remainingValueCents)`, capped at the
 * remaining balance. Exact BigInt arithmetic keeps the boundary trustworthy.
 */
export function computeTopupRevokeMicros(
  remainingMicros: number,
  deltaCents: number,
  remainingValueCents: number,
): number {
  if (!Number.isSafeInteger(remainingMicros) || remainingMicros < 0) {
    throw new Error(`remainingMicros must be a non-negative safe integer, got ${remainingMicros}`);
  }
  if (!Number.isSafeInteger(deltaCents) || deltaCents <= 0) {
    throw new Error(`deltaCents must be a positive safe integer, got ${deltaCents}`);
  }
  if (!Number.isSafeInteger(remainingValueCents) || remainingValueCents <= 0) {
    throw new Error(
      `remainingValueCents must be a positive safe integer, got ${remainingValueCents}`,
    );
  }
  if (remainingMicros === 0) return 0;
  const numerator = BigInt(remainingMicros) * BigInt(deltaCents);
  const denominator = BigInt(remainingValueCents);
  const rounded = (numerator + denominator - 1n) / denominator;
  const remaining = BigInt(remainingMicros);
  return Number(rounded > remaining ? remaining : rounded);
}
