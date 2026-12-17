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
import { planBillingCatalogSnapshot } from "../store/billing-catalog";
import type { D1Like, D1StatementLike } from "../store/types";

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
  rpPerCredit: number;
  byokRateBps: number;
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

function summaryOfVersion(
  planId: string,
  name: string,
  version: BillingCatalogVersion,
): CatalogPublishSummary {
  if (version.priceCents === null) {
    throw new Error(`billing catalog snapshot for '${planId}' has no price`);
  }
  return {
    planId,
    name,
    catalogVersionId: version.id,
    effectiveFrom: version.effectiveFrom,
    priceCents: version.priceCents,
    includedMembers: version.includedMembers,
    appsPerWorkspace: version.appsPerWorkspace,
    sharedBotAllowed: version.sharedBotAllowed,
    includedCreditMicros: version.includedCreditMicros,
    creditsUnlimited: version.creditsUnlimited,
    rpPerCredit: version.rpPerCredit,
    byokRateBps: version.byokRateBps,
  };
}

/** The previewed commercial terms, stable across publish-time timestamps. */
function termsOf(summary: CatalogPublishSummary): unknown[] {
  return [
    summary.planId,
    summary.priceCents,
    summary.includedMembers,
    summary.appsPerWorkspace,
    summary.sharedBotAllowed,
    summary.includedCreditMicros,
    summary.creditsUnlimited,
    summary.rpPerCredit,
    summary.byokRateBps,
  ];
}

async function termsDigest(plans: CatalogPublishSummary[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(plans.map(termsOf)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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
): Promise<
  { kind: "ok"; previewDigest: string; plans: CatalogPublishPreview[] } | CatalogPublishRefusal
> {
  const targets = await resolvePublishTargets(db, planId);
  if ("kind" in targets) return targets;
  const instant = now.toISOString();
  const plans: CatalogPublishPreview[] = [];
  for (const row of targets.rows) {
    const planned = await planBillingCatalogSnapshot(db, row.id, instant, now);
    plans.push({
      ...summaryOfVersion(row.id, row.name, planned.version),
      willPublish: planned.statements.length > 0,
    });
  }
  const previewDigest = await termsDigest(
    plans.map(({ willPublish: _willPublish, ...summary }) => summary),
  );
  return { kind: "ok", previewDigest, plans };
}

type PublishGuardState = {
  profileId: string;
  monthlyRp: number | null;
  firstSnapshot: boolean;
};

async function readPublishGuardState(
  db: D1Like,
  planId: string,
  instant: string,
): Promise<PublishGuardState | null> {
  const profile = await db
    .prepare(
      `SELECT id FROM quota_profiles
        WHERE effective_from <= ?1
        ORDER BY effective_from DESC LIMIT 1`,
    )
    .bind(instant)
    .first<{ id: string }>();
  if (profile === null) return null;
  const ceiling = await db
    .prepare(`SELECT monthly_rp FROM quota_profile_plans WHERE profile_id = ?1 AND plan_id = ?2`)
    .bind(profile.id, planId)
    .first<{ monthly_rp: number | null }>();
  if (ceiling === null) return null;
  const existing = await db
    .prepare(`SELECT 1 AS present FROM billing_catalog_versions WHERE plan_id = ?1 LIMIT 1`)
    .bind(planId)
    .first<{ present: number }>();
  return {
    profileId: profile.id,
    monthlyRp: ceiling.monthly_rp,
    firstSnapshot: existing === null,
  };
}

/**
 * The in-batch fence: reusing the stored or planned snapshot id with a guard
 * effective_from makes the insert collide on the unique id and abort the whole
 * publish batch when the plan, quota profile, ceiling or first-snapshot state
 * no longer matches the previewed terms at the moment the batch executes.
 */
function publishGuardStatement(
  db: D1Like,
  terms: CatalogPublishSummary,
  instant: string,
  nowIso: string,
  guard: PublishGuardState,
): D1StatementLike {
  return db
    .prepare(
       `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, included_members, shared_bot_allowed,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       )
       SELECT COALESCE(
                (SELECT id FROM billing_catalog_versions WHERE plan_id = ?1 AND effective_from = ?2 LIMIT 1),
                ?13
              ),
              ?1, 'preview-stale-guard', 0, 0, 1, 1, 0, ?3
        WHERE EXISTS (
          SELECT 1 FROM plans p
           WHERE p.id = ?1
             AND (p.monthly_price_cents IS NOT ?4
               OR p.included_members IS NOT ?5
               OR (CASE WHEN p.id = 'free' THEN 0 ELSE p.apps_per_workspace END) IS NOT ?6
               OR p.shared_bot_allowed IS NOT ?7)
        )
        OR NOT EXISTS (
          SELECT 1 FROM quota_profiles q
           WHERE q.id = (SELECT id FROM quota_profiles WHERE effective_from <= ?2 ORDER BY effective_from DESC LIMIT 1)
             AND q.id = ?8
             AND q.rp_per_credit IS ?9
             AND q.byok_rate_bps IS ?10
        )
        OR NOT EXISTS (
          SELECT 1 FROM quota_profile_plans qp
           WHERE qp.profile_id = ?8 AND qp.plan_id = ?1
             AND qp.monthly_rp IS ?11
        )
        OR (?12 = 1 AND EXISTS (
          SELECT 1 FROM billing_catalog_versions v
           WHERE v.plan_id = ?1 AND v.effective_from <> ?2
        ))`,
    )
    .bind(
      terms.planId,
      instant,
      nowIso,
      terms.priceCents,
      terms.includedMembers,
      terms.appsPerWorkspace,
      terms.sharedBotAllowed ? 1 : 0,
      guard.profileId,
      terms.rpPerCredit,
      terms.byokRateBps,
      guard.monthlyRp,
      guard.firstSnapshot ? 1 : 0,
      terms.catalogVersionId,
    );
}

/**
 * Publish idempotently and atomically, bound to the exact terms the operator
 * previewed. Every target snapshot, its in-batch fence and the audit row run
 * in one D1 batch: a changed price/quota profile or a concurrent first
 * publication aborts the whole batch, and a stale digest refuses before any
 * write. An existing covering snapshot is returned unchanged.
 */
export async function publishBillingCatalog(
  db: D1Like,
  now: Date,
  input: { planId?: string; previewDigest: string; actorLogin: string; auditId: string },
): Promise<
  | { kind: "ok"; plans: CatalogPublishSummary[] }
  | CatalogPublishRefusal
  | { kind: "preview_stale" }
> {
  const preview = await previewBillingCatalogPublish(db, now, input.planId);
  if (preview.kind !== "ok") return preview;
  if (preview.previewDigest !== input.previewDigest) return { kind: "preview_stale" };
  const instant = now.toISOString();
  const plans: CatalogPublishSummary[] = [];
  const statements: D1StatementLike[] = [];
  for (const previewed of preview.plans) {
    const guard = await readPublishGuardState(db, previewed.planId, instant);
    if (guard === null) return { kind: "preview_stale" };
    const planned = await planBillingCatalogSnapshot(db, previewed.planId, instant, now);
    const summary = summaryOfVersion(previewed.planId, previewed.name, planned.version);
    if (JSON.stringify(termsOf(summary)) !== JSON.stringify(termsOf(previewed))) {
      return { kind: "preview_stale" };
    }
    statements.push(...planned.statements);
    if (planned.conflictFence !== null) statements.push(planned.conflictFence);
    statements.push(publishGuardStatement(db, summary, instant, instant, guard));
    plans.push(summary);
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO platform_audit_events
           (id, actor_login, action, target_type, target_id, detail_json, created_at)
         VALUES (?, ?, 'billing.catalog.publish', 'billing_catalog', ?, ?, ?)`,
      )
      .bind(
        input.auditId,
        input.actorLogin,
        input.planId ?? "all",
        JSON.stringify({
          plans: plans.map(({ planId, catalogVersionId }) => ({ planId, catalogVersionId })),
        }),
        instant,
      ),
  );
  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed: billing_catalog_versions\.id/.test(message)) {
      return { kind: "preview_stale" };
    }
    throw err;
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
  audit: { actorLogin: string; now: string; auditId: string },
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
  try {
    const [result] = await db.batch([
      db
        .prepare(
          `UPDATE plans SET monthly_price_cents = ?1
            WHERE id = ?2
              AND NOT EXISTS (SELECT 1 FROM billing_catalog_versions WHERE plan_id = ?2)`,
        )
        .bind(monthlyPriceCents, planId),
      db
        .prepare(
          `INSERT INTO platform_audit_events
             (id, actor_login, action, target_type, target_id, detail_json, created_at)
           SELECT ?, ?, 'billing.plan_price.set', 'billing_catalog', ?, ?, ?
            WHERE changes() > 0`,
        )
        .bind(
          audit.auditId,
          audit.actorLogin,
          planId,
          JSON.stringify({ monthlyPriceCents }),
          audit.now,
        ),
    ]);
    if ((result?.meta.changes ?? 0) === 0) return { kind: "plan_frozen", planId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/plans is frozen once a catalog snapshot references it/.test(message)) {
      return { kind: "plan_frozen", planId };
    }
    throw err;
  }
  return { kind: "ok", planId, monthlyPriceCents };
}
