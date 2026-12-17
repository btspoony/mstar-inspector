/**
 * Operator control over the commercial catalog: environment-scoped plan
 * pricing before the first snapshot freezes a plan, and explicit snapshot
 * publication.
 *
 * Every environment owns its own D1, so writing `plans` here configures only
 * the environment serving the request — no shared migration carries a price.
 * Once a snapshot references a plan, migration 0142 freezes that row; this
 * module refuses early with `plan_frozen` and the database trigger stays the
 * final guard.
 */
import type { BillingCatalogVersion } from "../contracts/billing";
import {
  ensureBillingCatalogSnapshot,
  planBillingCatalogSnapshot,
} from "../store/billing-catalog";
import type { D1Like } from "../store/types";

type PlanControlRow = {
  id: string;
  name: string;
  monthly_price_cents: number | null;
  included_members: number | null;
};

/** The frozen terms one publication writes or reuses for a plan. */
export type CatalogPublishSummary = {
  planId: string;
  name: string;
  catalogVersionId: string;
  effectiveFrom: string;
  priceCents: number;
  includedMembers: number;
  appsPerWorkspace: number | null;
  sharedBotAllowed: boolean;
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
};

export type CatalogPublishPreview = CatalogPublishSummary & { willPublish: boolean };

export type CatalogPublishRefusal =
  | { kind: "unknown_plan"; planId: string }
  | { kind: "plan_unpriced"; planId: string }
  | { kind: "plan_not_sellable"; planId: string };

/** One plan row plus its snapshot liveness, for the operator console. */
export type BillingPlanControlRow = {
  planId: string;
  name: string;
  monthlyPriceCents: number | null;
  includedMembers: number | null;
  frozen: boolean;
  snapshot: {
    catalogVersionId: string;
    effectiveFrom: string;
    priceCents: number | null;
  } | null;
};

export type SetBillingPlanPriceOutcome =
  | { kind: "ok"; planId: string; monthlyPriceCents: number }
  | { kind: "unknown_plan"; planId: string }
  | { kind: "plan_frozen"; planId: string }
  | { kind: "plan_not_sellable"; planId: string };

async function readPlanRows(db: D1Like): Promise<PlanControlRow[]> {
  const result = await db
    .prepare(
      `SELECT id, name, monthly_price_cents, included_members
         FROM plans
        ORDER BY id`,
    )
    .all<PlanControlRow>();
  return result.results;
}

/** Refuse an unpriced or unsellable target before any snapshot row is written. */
async function resolvePublishTargets(
  db: D1Like,
  planId: string | undefined,
): Promise<{ rows: PlanControlRow[] } | CatalogPublishRefusal> {
  const rows = await readPlanRows(db);
  if (planId !== undefined) {
    const row = rows.find((entry) => entry.id === planId);
    if (row === undefined) return { kind: "unknown_plan", planId };
    if (row.included_members === null) return { kind: "plan_not_sellable", planId };
    if (row.monthly_price_cents === null) return { kind: "plan_unpriced", planId };
    return { rows: [row] };
  }
  const sellable = rows.filter((row) => row.included_members !== null);
  const unpriced = sellable.find((row) => row.monthly_price_cents === null);
  if (unpriced !== undefined) return { kind: "plan_unpriced", planId: unpriced.id };
  return { rows: sellable };
}

function summaryOf(
  row: PlanControlRow,
  version: BillingCatalogVersion,
): CatalogPublishSummary {
  if (version.priceCents === null) {
    throw new Error(`billing catalog snapshot for '${row.id}' has no price`);
  }
  return {
    planId: row.id,
    name: row.name,
    catalogVersionId: version.id,
    effectiveFrom: version.effectiveFrom,
    priceCents: version.priceCents,
    includedMembers: version.includedMembers,
    appsPerWorkspace: version.appsPerWorkspace,
    sharedBotAllowed: version.sharedBotAllowed,
    includedCreditMicros: version.includedCreditMicros,
    creditsUnlimited: version.creditsUnlimited,
  };
}

/** Every `plans` row with whether an immutable snapshot has frozen it. */
export async function listBillingPlanControlState(
  db: D1Like,
): Promise<BillingPlanControlRow[]> {
  const rows = await readPlanRows(db);
  const plans: BillingPlanControlRow[] = [];
  for (const row of rows) {
    const snapshot = await db
      .prepare(
        `SELECT id, effective_from, price_cents
           FROM billing_catalog_versions
          WHERE plan_id = ?1
          ORDER BY effective_from DESC, created_at DESC
          LIMIT 1`,
      )
      .bind(row.id)
      .first<{ id: string; effective_from: string; price_cents: number | null }>();
    plans.push({
      planId: row.id,
      name: row.name,
      monthlyPriceCents: row.monthly_price_cents,
      includedMembers: row.included_members,
      frozen: snapshot !== null,
      snapshot:
        snapshot === null
          ? null
          : {
              catalogVersionId: snapshot.id,
              effectiveFrom: snapshot.effective_from,
              priceCents: snapshot.price_cents,
            },
    });
  }
  return plans;
}

/**
 * Dry-run: resolve each target snapshot without writing a row or freezing a
 * plan. `willPublish` is false when the covering snapshot already exists.
 */
export async function previewBillingCatalogPublish(
  db: D1Like,
  now: Date,
  planId?: string,
): Promise<{ kind: "ok"; plans: CatalogPublishPreview[] } | CatalogPublishRefusal> {
  const targets = await resolvePublishTargets(db, planId);
  if ("kind" in targets) return targets;
  const instant = now.toISOString();
  const plans: CatalogPublishPreview[] = [];
  for (const row of targets.rows) {
    const planned = await planBillingCatalogSnapshot(db, row.id, instant, now);
    plans.push({
      ...summaryOf(row, planned.version),
      willPublish: planned.statements.length > 0,
    });
  }
  return { kind: "ok", plans };
}

/**
 * Publish idempotently: an existing covering snapshot is returned unchanged,
 * so a retried publication never adds a second version for the same instant.
 */
export async function publishBillingCatalog(
  db: D1Like,
  now: Date,
  planId?: string,
): Promise<{ kind: "ok"; plans: CatalogPublishSummary[] } | CatalogPublishRefusal> {
  const targets = await resolvePublishTargets(db, planId);
  if ("kind" in targets) return targets;
  const instant = now.toISOString();
  const plans: CatalogPublishSummary[] = [];
  for (const row of targets.rows) {
    const version = await ensureBillingCatalogSnapshot(db, row.id, instant, now);
    plans.push(summaryOf(row, version));
  }
  return { kind: "ok", plans };
}

/**
 * Set the current environment's monthly price for one sellable plan while its
 * row is still mutable. A plan with any snapshot is frozen and refused before
 * the UPDATE, matching the 0142 trigger.
 */
export async function setBillingPlanPrice(
  db: D1Like,
  planId: string,
  monthlyPriceCents: number,
): Promise<SetBillingPlanPriceOutcome> {
  const row = await db
    .prepare(
      `SELECT id, monthly_price_cents, included_members
         FROM plans
        WHERE id = ?1`,
    )
    .bind(planId)
    .first<{
      id: string;
      monthly_price_cents: number | null;
      included_members: number | null;
    }>();
  if (row === null) return { kind: "unknown_plan", planId };
  if (row.included_members === null) return { kind: "plan_not_sellable", planId };
  const frozen = await db
    .prepare(`SELECT 1 AS found FROM billing_catalog_versions WHERE plan_id = ?1 LIMIT 1`)
    .bind(planId)
    .first<{ found: number }>();
  if (frozen !== null) return { kind: "plan_frozen", planId };
  await db
    .prepare(`UPDATE plans SET monthly_price_cents = ?1 WHERE id = ?2`)
    .bind(monthlyPriceCents, planId)
    .run();
  return { kind: "ok", planId, monthlyPriceCents };
}
