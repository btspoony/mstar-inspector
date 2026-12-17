/**
 * Immutable commercial catalog snapshots — the commercial authority.
 *
 * From its first row on, `billing_catalog_versions` IS the catalogue: a period
 * resolves the newest snapshot effective at or before its start, and the
 * mutable `plans` rows are never a historical source. That is why migration
 * 0142 freezes `plans` with a trigger the moment a snapshot references it —
 * otherwise an un-snapshotted term change would silently rewrite what a later
 * snapshot inherits, and a past period would be priced from something it was
 * never sold under.
 *
 * The one exception is the FIRST snapshot: it has to come from somewhere, so it
 * may be derived from `plans` only while `at` is within
 * {@link INITIAL_SNAPSHOT_CLOCK_SKEW_MS} of the write clock — the ordinary
 * first checkout, whose period start is a few seconds old by the time the event
 * lands. An older first start is a backfill, and a backfill needs an explicit
 * `catalogVersionId` (or a future backfill writer), so it fails closed rather
 * than inventing a price from today's rows.
 *
 * A newer quota profile is the one term source that may legitimately move: a
 * new period under it appends a new snapshot that carries the frozen
 * plan-derived terms plus the new conversion and BYOK rate.
 */
import type { BillingCatalogVersion } from "../contracts/billing";
import { CREDIT_MICROS_PER_CREDIT } from "../contracts/billing";
import { normalizeRfc3339 } from "../contracts/rfc3339";
import { FREE_PLAN_ID } from "../dashboard/entitlement";
import { planMonthlyRp, resolveQuotaProfile } from "./quota-store";
import type { D1Like, D1StatementLike } from "./types";

/**
 * How far before the write clock a FIRST snapshot may reach back into `plans`.
 * A checkout's period start is minted milliseconds before the canonical event
 * resolves it; five minutes absorbs retries and clock skew without admitting a
 * genuine backfill, which must name its snapshot explicitly.
 */
export const INITIAL_SNAPSHOT_CLOCK_SKEW_MS = 5 * 60 * 1000;

type PlanRow = {
  id: string;
  monthly_price_cents: number | null;
  included_members: number | null;
  apps_per_workspace: number | null;
  shared_bot_allowed: number;
};

type CatalogRow = {
  id: string;
  plan_id: string;
  effective_from: string;
  price_cents: number | null;
  included_members: number;
  apps_per_workspace: number | null;
  shared_bot_allowed: number;
  included_credit_micros: number | null;
  credits_unlimited: number;
  rp_per_credit: number;
  byok_rate_bps: number;
  created_at: string;
};

const CATALOG_COLUMNS = `id, plan_id, effective_from, price_cents, included_members,
  apps_per_workspace, shared_bot_allowed, included_credit_micros, credits_unlimited,
  rp_per_credit, byok_rate_bps, created_at`;

/** The plan-derived terms: frozen once the first snapshot captures them. */
type PlanTerms = {
  priceCents: number | null;
  includedMembers: number;
  appsPerWorkspace: number | null;
  sharedBotAllowed: boolean;
};

/** The quota-derived terms: the only ones a newer profile may move. */
type QuotaTerms = {
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  rpPerCredit: number;
  byokRateBps: number;
};

type CatalogTerms = PlanTerms & QuotaTerms;

function catalogVersion(row: CatalogRow): BillingCatalogVersion {
  return {
    id: row.id,
    planId: row.plan_id,
    effectiveFrom: row.effective_from,
    priceCents: row.price_cents,
    includedMembers: row.included_members,
    appsPerWorkspace: row.apps_per_workspace,
    sharedBotAllowed: row.shared_bot_allowed !== 0,
    includedCreditMicros: row.included_credit_micros,
    creditsUnlimited: row.credits_unlimited !== 0,
    rpPerCredit: row.rp_per_credit,
    byokRateBps: row.byok_rate_bps,
    createdAt: row.created_at,
  };
}

/**
 * The App capability a snapshot freezes — the same resolution the entitlement
 * gate applies, minus the Pro live setting: `free` owns no App at any count
 * (`entitlement.ts#withAppCap`), every other plan keeps its catalogue column,
 * and NULL is genuinely uncapped. The Pro live setting is deliberately NOT
 * read: a snapshot that copied it would move whenever an operator changed the
 * setting, which is exactly what freezing forbids.
 */
function appCap(plan: PlanRow): number | null {
  if (plan.id === FREE_PLAN_ID) return 0;
  return plan.apps_per_workspace;
}

/**
 * The included allowance in micro-Credits: `monthlyRp × 1_000_000 ÷
 * rp_per_credit`, rounded half up like every other Credit amount. BigInt keeps
 * the product exact, and a result the column cannot hold (`> 0`) is refused
 * instead of being written as a zero allowance.
 */
function includedCreditMicros(
  planId: string,
  monthlyRp: number | null,
  rpPerCredit: number,
): number | null {
  if (monthlyRp === null) return null;
  const scaled = BigInt(monthlyRp) * BigInt(CREDIT_MICROS_PER_CREDIT);
  const micros = (scaled * 2n + BigInt(rpPerCredit)) / (2n * BigInt(rpPerCredit));
  const value = Number(micros);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `billing catalog cannot express plan '${planId}': ${monthlyRp} RP at ${rpPerCredit} RP per Credit is not a positive whole number of micro-Credits`,
    );
  }
  return value;
}

/**
 * The plan-derived terms in force. A NULL seat cap is not a sold term — the
 * non-commercial operator tier has no snapshot — so it refuses here rather than
 * freezing a row nothing can interpret. The commercial `plans` UPDATE/DELETE
 * trigger is what keeps these terms stable after the first snapshot.
 */
async function derivePlanTerms(db: D1Like, planId: string): Promise<PlanTerms> {
  const plan = await db
    .prepare(
      `SELECT id, monthly_price_cents, included_members, apps_per_workspace, shared_bot_allowed
         FROM plans WHERE id = ?1`,
    )
    .bind(planId)
    .first<PlanRow>();
  if (plan === null) {
    throw new Error(`billing catalog has no plan '${planId}'`);
  }
  if (plan.included_members === null) {
    throw new Error(
      `billing catalog cannot snapshot plan '${planId}': plans.included_members is NULL, and a non-commercial tier publishes no sold seat cap`,
    );
  }
  return {
    priceCents: plan.monthly_price_cents,
    includedMembers: plan.included_members,
    appsPerWorkspace: appCap(plan),
    sharedBotAllowed: plan.shared_bot_allowed !== 0,
  };
}

/**
 * The quota-derived terms at `instant`. A NULL ceiling is the explicit legacy
 * non-commercial state (`credits_unlimited`), never a zero allowance; an absent
 * ceiling row is a configuration defect, so it refuses with the profile's own
 * diagnostic instead of freezing a row nothing can interpret.
 */
async function deriveQuotaTerms(db: D1Like, planId: string, instant: string): Promise<QuotaTerms> {
  const profile = await resolveQuotaProfile(db, instant);
  const ceilingRows = await db
    .prepare(`SELECT plan_id, monthly_rp FROM quota_profile_plans WHERE profile_id = ?1`)
    .bind(profile.id)
    .all<{ plan_id: string; monthly_rp: number | null }>();
  const ceilings: Record<string, number | null> = {};
  for (const row of ceilingRows.results) ceilings[row.plan_id] = row.monthly_rp;
  const monthlyRp = planMonthlyRp(profile.id, ceilings, planId);

  return {
    includedCreditMicros: includedCreditMicros(planId, monthlyRp, profile.rpPerCredit),
    creditsUnlimited: monthlyRp === null,
    rpPerCredit: profile.rpPerCredit,
    byokRateBps: profile.byokRateBps,
  };
}

function sameQuotaTerms(row: CatalogRow, terms: QuotaTerms): boolean {
  return (
    row.included_credit_micros === terms.includedCreditMicros &&
    (row.credits_unlimited !== 0) === terms.creditsUnlimited &&
    row.rp_per_credit === terms.rpPerCredit &&
    row.byok_rate_bps === terms.byokRateBps
  );
}

/** The newest snapshot for `planId` at or before `instant`, or null. */
async function coveringSnapshot(
  db: D1Like,
  planId: string,
  instant: string,
): Promise<CatalogRow | null> {
  return db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM billing_catalog_versions
        WHERE plan_id = ?1 AND effective_from <= ?2
        ORDER BY effective_from DESC LIMIT 1`,
    )
    .bind(planId, instant)
    .first<CatalogRow>();
}

/** Whether this plan has ANY snapshot — the authority has started. */
async function hasAnySnapshot(db: D1Like, planId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS present FROM billing_catalog_versions WHERE plan_id = ?1 LIMIT 1`)
    .bind(planId)
    .first<{ present: number }>();
  return row !== null;
}

/** The deterministic id of the snapshot for one plan at one instant. */
function snapshotId(planId: string, instant: string): string {
  return `${planId}:${instant}`;
}

/** The insert for one immutable row; a concurrent twin leaves the first. */
function snapshotInsertStatement(
  db: D1Like,
  planId: string,
  instant: string,
  terms: CatalogTerms,
  nowIso: string,
): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT (plan_id, effective_from) DO NOTHING`,
    )
    .bind(
      snapshotId(planId, instant),
      planId,
      instant,
      terms.priceCents,
      terms.includedMembers,
      terms.appsPerWorkspace,
      terms.sharedBotAllowed ? 1 : 0,
      terms.includedCreditMicros,
      terms.creditsUnlimited ? 1 : 0,
      terms.rpPerCredit,
      terms.byokRateBps,
      nowIso,
    );
}

/** The in-memory row an insert at this instant will freeze. */
function plannedVersion(
  planId: string,
  instant: string,
  terms: CatalogTerms,
  nowIso: string,
): BillingCatalogVersion {
  return {
    id: snapshotId(planId, instant),
    planId,
    effectiveFrom: instant,
    priceCents: terms.priceCents,
    includedMembers: terms.includedMembers,
    appsPerWorkspace: terms.appsPerWorkspace,
    sharedBotAllowed: terms.sharedBotAllowed,
    includedCreditMicros: terms.includedCreditMicros,
    creditsUnlimited: terms.creditsUnlimited,
    rpPerCredit: terms.rpPerCredit,
    byokRateBps: terms.byokRateBps,
    createdAt: nowIso,
  };
}

async function readSnapshot(
  db: D1Like,
  planId: string,
  instant: string,
): Promise<CatalogRow | null> {
  return db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM billing_catalog_versions
        WHERE plan_id = ?1 AND effective_from = ?2`,
    )
    .bind(planId, instant)
    .first<CatalogRow>();
}

/**
 * The batch guard for a planned snapshot: it aborts the whole batch when the
 * stored row for this `(plan, effective_from)` differs from the terms the
 * caller derived its effects from. A silent `ON CONFLICT DO NOTHING` would
 * otherwise let a tenant grant one allowance while its period references the
 * row another writer materialized under different terms.
 *
 * The sentinel row reuses the stored snapshot id so the unique constraint
 * aborts the batch; an empty result inserts nothing.
 */
function snapshotFenceStatement(
  db: D1Like,
  planId: string,
  instant: string,
  terms: CatalogTerms,
  nowIso: string,
): D1StatementLike {
  return db
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, included_members, shared_bot_allowed,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       )
       SELECT ?12, ?1, 'preview-stale-guard', 0, 0, 1, 1, 0, ?3
        WHERE EXISTS (
          SELECT 1 FROM billing_catalog_versions
           WHERE plan_id = ?1 AND effective_from = ?2
             AND (price_cents IS NOT ?4
               OR included_members IS NOT ?5
               OR apps_per_workspace IS NOT ?6
               OR shared_bot_allowed IS NOT ?7
               OR included_credit_micros IS NOT ?8
               OR credits_unlimited IS NOT ?9
               OR rp_per_credit IS NOT ?10
               OR byok_rate_bps IS NOT ?11))`,
    )
    .bind(
      planId,
      instant,
      nowIso,
      terms.priceCents,
      terms.includedMembers,
      terms.appsPerWorkspace,
      terms.sharedBotAllowed ? 1 : 0,
      terms.includedCreditMicros,
      terms.creditsUnlimited ? 1 : 0,
      terms.rpPerCredit,
      terms.byokRateBps,
      snapshotId(planId, instant),
    );
}

function frozenPlanTerms(row: CatalogRow): PlanTerms {
  return {
    priceCents: row.price_cents,
    includedMembers: row.included_members,
    appsPerWorkspace: row.apps_per_workspace,
    sharedBotAllowed: row.shared_bot_allowed !== 0,
  };
}

/**
 * One snapshot resolution WITHOUT writing: the version a caller must use, the
 * immutable-insert statements that make it exist, and a batch guard that aborts
 * when a concurrent writer already stored different terms under the same key.
 *
 * The event path runs these statements and the guard inside its own
 * receipt/liveness batch, so a delivery that loses to retirement leaves no
 * global catalog version and no frozen `plans` row, and a delivery whose
 * planned terms lost a same-key race aborts instead of granting under one
 * allowance while referencing another. Quote paths run the statements
 * immediately via {@link ensureBillingCatalogSnapshot} and re-read the row.
 *
 * - No snapshot exists yet: `at` may create the initial one from `plans` and
 *   the quota profile, but only within {@link INITIAL_SNAPSHOT_CLOCK_SKEW_MS}
 *   of `now`. Anything older is a backfill and fails closed.
 * - A future first period also freezes the CURRENT authority from that same
 *   allowance floor up to the pinned period start, one row per scheduled quota
 *   segment. A quote timestamp or a first period that began seconds before this
 *   bootstrap is therefore admissible under its own real terms, including a
 *   segment change scheduled between the bootstrap and the future start; a
 *   period before the allowance still has no authority and fails closed. A
 *   scheduled segment whose terms cannot be built fails the whole resolution —
 *   an earlier row is never allowed to cover an unreadable segment.
 * - A snapshot exists and `at` is now, or earlier within
 *   INITIAL_SNAPSHOT_CLOCK_SKEW_MS (5 minutes): it is the CURRENT period — a
 *   renewal whose `periodStart` was minted seconds ago still lands here. The
 *   covering row supplies the frozen plan terms, the quota profile in force at
 *   `at` supplies the conversion terms, and a changed quota half appends a new
 *   row. Plan terms are never re-derived.
 * - A snapshot exists and `at` is older than that window: it is HISTORY, and
 *   the covering row is returned untouched — no quota profile is consulted, so
 *   a delayed resolution reproduces exactly what the period was sold under.
 * - A snapshot exists but none covers `at`: fail closed. A period before the
 *   authority began cannot be priced, and `plans` is not a historical source.
 *
 * `now` is the write clock: it bounds the initial derivation and is recorded as
 * `created_at`, so a reproduction can make both exact.
 */
export async function planBillingCatalogSnapshot(
  db: D1Like,
  planId: string,
  at: string,
  now: Date = new Date(),
): Promise<{
  version: BillingCatalogVersion;
  statements: D1StatementLike[];
  conflictFence: D1StatementLike | null;
}> {
  const instant = normalizeRfc3339(at);
  if (instant === undefined) {
    throw new Error(`billing catalog needs an RFC3339 instant, got '${at}'`);
  }
  const nowIso = now.toISOString();

  if (!(await hasAnySnapshot(db, planId))) {
    const skewMs = Math.abs(Date.parse(instant) - now.getTime());
    if (skewMs > INITIAL_SNAPSHOT_CLOCK_SKEW_MS) {
      throw new Error(
        `billing catalog has no snapshot for plan '${planId}' and ${instant} is ${Math.round(skewMs / 1000)}s from the write clock; the first snapshot may only be derived within ${INITIAL_SNAPSHOT_CLOCK_SKEW_MS / 60_000} minutes — backfill needs an explicit catalogVersionId`,
      );
    }
    const planTerms = await derivePlanTerms(db, planId);
    const statements: D1StatementLike[] = [];
    if (Date.parse(instant) > now.getTime()) {
      // A first snapshot pinned to a FUTURE period would leave the plan with
      // no snapshot covering the admissible near-current interval, so an
      // in-flight quote or first start that fixed an instant seconds earlier
      // would fail. Freeze the current authority across that whole allowance,
      // one row per quota segment actually in force: a start inside the
      // interval keeps its own effective terms instead of borrowing the
      // bootstrap's. The future period then gets its own row under the quota
      // terms in force at its start. All rows share the same plan terms from
      // the not-yet-frozen plans row.
      const authorityFrom = new Date(
        now.getTime() - INITIAL_SNAPSHOT_CLOCK_SKEW_MS,
      ).toISOString();
      const boundaries = await db
        .prepare(
          `SELECT effective_from FROM quota_profiles
            WHERE effective_from > ?1 AND effective_from < ?2
            ORDER BY effective_from`,
        )
        .bind(authorityFrom, instant)
        .all<{ effective_from: string }>();
      for (const authorityInstant of [authorityFrom, ...boundaries.results.map((row) => row.effective_from)]) {
        // A scheduled segment whose terms cannot be built must fail the whole
        // resolution: silently skipping it would let an earlier row cover the
        // gap with the wrong allowance.
        const quota = await deriveQuotaTerms(db, planId, authorityInstant);
        statements.push(
          snapshotInsertStatement(db, planId, authorityInstant, { ...planTerms, ...quota }, nowIso),
        );
      }
    }
    const terms = { ...planTerms, ...(await deriveQuotaTerms(db, planId, instant)) };
    statements.push(snapshotInsertStatement(db, planId, instant, terms, nowIso));
    return {
      version: plannedVersion(planId, instant, terms, nowIso),
      statements,
      conflictFence: snapshotFenceStatement(db, planId, instant, terms, nowIso),
    };
  }

  const covering = await coveringSnapshot(db, planId, instant);
  // A period start inside the clock-skew window is CURRENT, not history: a
  // renewal mints `periodStart` seconds before its event resolves it, and the
  // quota profile in force at that instant legitimately prices it. Only a
  // start older than the window is replay of a past period.
  const historical = now.getTime() - Date.parse(instant) > INITIAL_SNAPSHOT_CLOCK_SKEW_MS;
  if (historical) {
    if (covering === null) {
      throw new Error(
        `billing catalog has no snapshot covering plan '${planId}' at ${instant}; mutable plans are not a historical price source, so this period needs an explicit catalogVersionId`,
      );
    }
    return { version: catalogVersion(covering), statements: [], conflictFence: null };
  }

  // A snapshot exists, so none older than the authority can be priced.
  if (covering === null) {
    throw new Error(
      `billing catalog has no snapshot covering plan '${planId}' at ${instant}; mutable plans are not a historical price source, so this period needs an explicit catalogVersionId`,
    );
  }

  // An exact row for this period start IS the authority: a later profile
  // publication may materialize a new version at a different instant, but it
  // can never reprice a period whose key is already frozen.
  if (covering.effective_from === instant) {
    return { version: catalogVersion(covering), statements: [], conflictFence: null };
  }

  const quota = await deriveQuotaTerms(db, planId, instant);
  if (sameQuotaTerms(covering, quota)) {
    return { version: catalogVersion(covering), statements: [], conflictFence: null };
  }
  const terms = { ...frozenPlanTerms(covering), ...quota };
  return {
    version: plannedVersion(planId, instant, terms, nowIso),
    statements: [snapshotInsertStatement(db, planId, instant, terms, nowIso)],
    conflictFence: snapshotFenceStatement(db, planId, instant, terms, nowIso),
  };
}

/**
 * Resolve and publish the immutable snapshot for `planId` at `at`.
 *
 * The quote and Free-grant paths need the row to exist immediately, so they run
 * the plan's statements here and re-read the frozen row. Event paths use
 * {@link planBillingCatalogSnapshot} and run its statements inside their own
 * fenced batch instead.
 */
export async function ensureBillingCatalogSnapshot(
  db: D1Like,
  planId: string,
  at: string,
  now: Date = new Date(),
): Promise<BillingCatalogVersion> {
  const planned = await planBillingCatalogSnapshot(db, planId, at, now);
  for (const statement of planned.statements) await statement.run();
  if (planned.statements.length === 0) return planned.version;
  const frozen = await readSnapshot(db, planId, planned.version.effectiveFrom);
  if (frozen === null) {
    throw new Error(
      `billing catalog snapshot for '${planId}' at ${planned.version.effectiveFrom} was not stored`,
    );
  }
  return catalogVersion(frozen);
}

/** One public feed entry: a sellable plan and its current frozen snapshot. */
export type BillingCatalogFeedPlan = {
  planId: string;
  name: string;
  active: boolean;
  catalogVersionId: string;
  priceCents: number;
  currency: "USD";
  effectiveFrom: string;
  createdAt: string;
  includedMembers: number;
  appsPerWorkspace: number | null;
  sharedBotAllowed: boolean;
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  rpPerCredit: number;
  byokRateBps: number;
};

/**
 * The public gateway catalog feed: the sellable plans, each projected from the
 * newest immutable snapshot covering `now`. It is deliberately read-only — a
 * feed read must never create or move commercial authority — so a sellable plan
 * without a covering snapshot (or whose snapshot lost its price) fails the
 * whole feed closed rather than publishing a partial or fabricated catalog.
 */
export async function readBillingCatalogFeed(
  db: D1Like,
  now: Date,
): Promise<BillingCatalogFeedPlan[]> {
  const instant = now.toISOString();
  const rows = await db
    .prepare(
      `SELECT id, name FROM plans
        WHERE included_members IS NOT NULL AND monthly_price_cents IS NOT NULL
        ORDER BY id`,
    )
    .all<{ id: string; name: string }>();

  const plans: BillingCatalogFeedPlan[] = [];
  for (const row of rows.results) {
    const snapshot = await coveringSnapshot(db, row.id, instant);
    if (snapshot === null) {
      throw new Error(`billing catalog feed has no covering snapshot for '${row.id}'`);
    }
    if (snapshot.price_cents === null) {
      throw new Error(`billing catalog feed snapshot for '${row.id}' has no price`);
    }
    plans.push({
      planId: snapshot.plan_id,
      name: row.name,
      active: true,
      catalogVersionId: snapshot.id,
      priceCents: snapshot.price_cents,
      currency: "USD",
      effectiveFrom: snapshot.effective_from,
      createdAt: snapshot.created_at,
      includedMembers: snapshot.included_members,
      appsPerWorkspace: snapshot.apps_per_workspace,
      sharedBotAllowed: snapshot.shared_bot_allowed !== 0,
      includedCreditMicros: snapshot.included_credit_micros,
      creditsUnlimited: snapshot.credits_unlimited !== 0,
      rpPerCredit: snapshot.rp_per_credit,
      byokRateBps: snapshot.byok_rate_bps,
    });
  }
  return plans;
}

/** One plan as the tenant catalog quotes it: its name plus its frozen terms. */
export type BillingCatalogQuote = {
  planId: string;
  name: string;
  catalogVersion: BillingCatalogVersion;
};

/**
 * The sold plans, each quoted from its PUBLISHED covering snapshot at `at`.
 *
 * A tenant catalog read never creates commercial authority: only an explicit
 * operator catalog publish (or a paid event path) writes a snapshot. A sellable
 * plan without a covering snapshot, and an unconfigured (unpriced) plan, are
 * omitted — writing a first snapshot here would freeze a plan before the
 * operator confirmed publication. The operator-only tier has no sold seat cap
 * and is never a catalog plan.
 */
export async function quoteBillingCatalog(
  db: D1Like,
  at: string,
): Promise<BillingCatalogQuote[]> {
  const instant = normalizeRfc3339(at);
  if (instant === undefined) {
    throw new Error(`billing catalog needs an RFC3339 instant, got '${at}'`);
  }
  const rows = await db
    .prepare(
      `SELECT id, name FROM plans
        WHERE included_members IS NOT NULL AND monthly_price_cents IS NOT NULL
        ORDER BY id`,
    )
    .all<{ id: string; name: string }>();
  const quotes: BillingCatalogQuote[] = [];
  for (const row of rows.results) {
    const snapshot = await coveringSnapshot(db, row.id, instant);
    if (snapshot === null || snapshot.price_cents === null) continue;
    quotes.push({ planId: row.id, name: row.name, catalogVersion: catalogVersion(snapshot) });
  }
  return quotes;
}

/**
 * The one plan a checkout may start, or `null` when it cannot be sold now.
 *
 * `null` covers an unknown id, the operator-only tier, an unconfigured price,
 * and a priced plan with no published covering snapshot — nothing is written,
 * so an unpublished or unpriced plan is never frozen by a checkout attempt.
 */
export async function quoteBillingPlan(
  db: D1Like,
  planId: string,
  at: string,
): Promise<BillingCatalogVersion | null> {
  const sellable = await db
    .prepare(
      `SELECT 1 AS sellable FROM plans
        WHERE id = ?1 AND included_members IS NOT NULL AND monthly_price_cents IS NOT NULL`,
    )
    .bind(planId)
    .first<{ sellable: number }>();
  if (sellable === null) return null;
  const instant = normalizeRfc3339(at);
  if (instant === undefined) {
    throw new Error(`billing catalog needs an RFC3339 instant, got '${at}'`);
  }
  const snapshot = await coveringSnapshot(db, planId, instant);
  if (snapshot === null || snapshot.price_cents === null) return null;
  return catalogVersion(snapshot);
}
