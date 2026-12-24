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
import {
  coveringTopupCatalogVersion,
  readTopupPack,
  type BillingTopupCatalogVersion,
} from "./billing-topup-packs";
import { planMonthlyRp, resolveQuotaProfile } from "./quota-store";
import type { D1Like, D1StatementLike } from "./types";

/**
 * How far before the write clock a FIRST snapshot may reach back into `plans`.
 * A checkout's period start is minted milliseconds before the canonical event
 * resolves it; five minutes absorbs retries and clock skew without admitting a
 * genuine backfill, which must name its snapshot explicitly.
 */
export const INITIAL_SNAPSHOT_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * How far after the write clock a signed snapshot's `generatedAt` may be before
 * the intake refuses it: a future-dated snapshot never becomes the watermark.
 */
export const BILLING_CATALOG_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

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
export type QuotaTerms = {
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  rpPerCredit: number;
  byokRateBps: number;
};

export class QuotaTermsUnrepresentableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaTermsUnrepresentableError";
  }
}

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
    throw new QuotaTermsUnrepresentableError(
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
 * The pure quota-derived terms for one plan ceiling under a profile's rates.
 * A NULL ceiling is the explicit legacy non-commercial state
 * (`credits_unlimited`), never a zero allowance.
 */
export function quotaTermsForCeiling(
  planId: string,
  monthlyRp: number | null,
  profile: { rpPerCredit: number; byokRateBps: number },
): QuotaTerms {
  return {
    includedCreditMicros: includedCreditMicros(planId, monthlyRp, profile.rpPerCredit),
    creditsUnlimited: monthlyRp === null,
    rpPerCredit: profile.rpPerCredit,
    byokRateBps: profile.byokRateBps,
  };
}

/**
 * The quota-derived terms at `instant`. An absent ceiling row is a
 * configuration defect, so it refuses with the profile's own diagnostic
 * instead of freezing a row nothing can interpret.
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

  return quotaTermsForCeiling(planId, monthlyRp, profile);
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
 * The sentinel row reuses the stored snapshot id so the primary key aborts the
 * batch regardless of how that row was created; a matching or missing row
 * inserts nothing.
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
       SELECT v.id, ?1, 'preview-stale-guard', 0, 0, 1, 1, 0, ?3
         FROM billing_catalog_versions v
        WHERE v.plan_id = ?1 AND v.effective_from = ?2
          AND (v.price_cents IS NOT ?4
            OR v.included_members IS NOT ?5
            OR v.apps_per_workspace IS NOT ?6
            OR v.shared_bot_allowed IS NOT ?7
            OR v.included_credit_micros IS NOT ?8
            OR v.credits_unlimited IS NOT ?9
            OR v.rp_per_credit IS NOT ?10
            OR v.byok_rate_bps IS NOT ?11)`,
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

/** One immutable catalog version a quota materialization intends to append. */
export type MaterializedCatalogPlan = {
  planId: string;
  catalogVersionId: string;
  effectiveFrom: string;
};

/** The quota version a materialization is derived from: stored or staged. */
export type QuotaMaterializationSource = {
  profileId: string;
  effectiveFrom: string;
  rpPerCredit: number;
  byokRateBps: number;
  monthlyRp: Record<string, number | null>;
};

/** The insert/fence batch one materialization plans across all eligible plans. */
export type CatalogMaterializationPlan = {
  versions: MaterializedCatalogPlan[];
  statements: D1StatementLike[];
};

/** The covering catalog row an Ops state reader sees for one plan. */
export type CoveringCatalogVersion = {
  planId: string;
  catalogVersionId: string;
  effectiveFrom: string;
  priceCents: number | null;
  includedCreditMicros: number | null;
  creditsUnlimited: boolean;
  rpPerCredit: number;
  byokRateBps: number;
};

/** The last accepted inbound Gateway snapshot, as read by the Ops state surface. */
export type BillingCatalogSyncState = {
  generatedAt: string;
  receivedAt: string;
};

/** Read the single Gateway sync marker; internal materialization never writes it. */
export async function readBillingCatalogSync(db: D1Like): Promise<BillingCatalogSyncState | null> {
  const row = await db
    .prepare(
      "SELECT generated_at, received_at FROM billing_catalog_sync WHERE id = 'catalog'",
    )
    .first<{ generated_at: string; received_at: string }>();
  return row === null
    ? null
    : {
        generatedAt: row.generated_at,
        receivedAt: row.received_at,
      };
}

/**
 * Plan immutable catalog versions for the quota terms of `quota`.
 *
 * Reads only `plans` and `billing_catalog_versions`; never `quota_profiles` or
 * `billing_catalog_sync`. A plan with no covering snapshot, a NULL price, or
 * equal quota terms is a no-op. Every insert is paired with the same-key fence
 * so a conflicting row aborts the whole batch.
 */
export async function planCatalogMaterializationForQuota(
  db: D1Like,
  quota: QuotaMaterializationSource,
  now: Date,
  anchor: "profile-boundary" | "now",
): Promise<CatalogMaterializationPlan> {
  const nowIso = now.toISOString();
  const plans = await db
    .prepare(
      `SELECT id, monthly_price_cents, included_members, apps_per_workspace, shared_bot_allowed
         FROM plans WHERE included_members IS NOT NULL ORDER BY id`,
    )
    .all<PlanRow>();
  const versions: MaterializedCatalogPlan[] = [];
  const statements: D1StatementLike[] = [];

  for (const plan of plans.results) {
    const covering = await coveringSnapshot(db, plan.id, nowIso);
    if (covering === null || covering.price_cents === null) continue;
    const monthlyRp = planMonthlyRp(quota.profileId, quota.monthlyRp, plan.id);
    const quotaTerms = quotaTermsForCeiling(plan.id, monthlyRp, quota);
    if (sameQuotaTerms(covering, quotaTerms)) continue;

    const candidate =
      anchor === "profile-boundary" && quota.effectiveFrom > covering.effective_from
        ? quota.effectiveFrom
        : nowIso;
    if (candidate <= covering.effective_from) {
      if (anchor === "now") {
        console.warn({
          event: "ops_catalog_materialize_same_instant",
          planId: plan.id,
          coveringEffectiveFrom: covering.effective_from,
        });
      }
      continue;
    }

    const terms: CatalogTerms = { ...frozenPlanTerms(covering), ...quotaTerms };
    statements.push(
      snapshotInsertStatement(db, plan.id, candidate, terms, nowIso),
      snapshotFenceStatement(db, plan.id, candidate, terms, nowIso),
    );
    versions.push({
      planId: plan.id,
      catalogVersionId: snapshotId(plan.id, candidate),
      effectiveFrom: candidate,
    });
  }

  return { versions, statements };
}

/** The outcome of reconciling Free's frozen shared-bot term with the runtime switch. */
export type FreeSharedBotCatalogOutcome = {
  outcome: "appended" | "unchanged" | "no-snapshot";
  catalogVersionId: string | null;
  effectiveFrom: string | null;
  sharedBotAllowed: boolean;
};

/**
 * Append an immutable Free catalog version when the runtime shared-bot switch
 * differs from the covering snapshot's frozen term. Every other term is copied
 * from that covering row; an equal term is `unchanged`, and an unpublished
 * plan (`no-snapshot`) writes nothing. `plans` is never updated.
 */
export async function materializeFreeSharedBotAllowed(
  db: D1Like,
  sharedBotAllowed: boolean,
  now: Date = new Date(),
): Promise<FreeSharedBotCatalogOutcome> {
  const nowIso = now.toISOString();
  const covering = await coveringSnapshot(db, FREE_PLAN_ID, nowIso);
  if (covering === null) {
    return { outcome: "no-snapshot", catalogVersionId: null, effectiveFrom: null, sharedBotAllowed };
  }
  if ((covering.shared_bot_allowed !== 0) === sharedBotAllowed) {
    return {
      outcome: "unchanged",
      catalogVersionId: covering.id,
      effectiveFrom: covering.effective_from,
      sharedBotAllowed,
    };
  }
  const candidate =
    nowIso > covering.effective_from
      ? nowIso
      : new Date(Date.parse(covering.effective_from) + 1).toISOString();
  const terms: CatalogTerms = {
    priceCents: covering.price_cents,
    includedMembers: covering.included_members,
    appsPerWorkspace: covering.apps_per_workspace,
    sharedBotAllowed,
    includedCreditMicros: covering.included_credit_micros,
    creditsUnlimited: covering.credits_unlimited !== 0,
    rpPerCredit: covering.rp_per_credit,
    byokRateBps: covering.byok_rate_bps,
  };
  const results = await db.batch([
    snapshotInsertStatement(db, FREE_PLAN_ID, candidate, terms, nowIso),
    snapshotFenceStatement(db, FREE_PLAN_ID, candidate, terms, nowIso),
  ]);
  return {
    outcome: (results[0]?.meta.changes ?? 0) > 0 ? "appended" : "unchanged",
    catalogVersionId: snapshotId(FREE_PLAN_ID, candidate),
    effectiveFrom: candidate,
    sharedBotAllowed,
  };
}

/**
 * Resolve the active quota profile at `now`, materialize its due catalog
 * crossings, and return only the versions whose inserts actually changed state.
 */
export async function materializeCatalogForActiveQuota(
  db: D1Like,
  now: Date = new Date(),
): Promise<{ profileId: string; versions: MaterializedCatalogPlan[] }> {
  const profile = await resolveQuotaProfile(db, now.toISOString());
  const ceilingRows = await db
    .prepare(`SELECT plan_id, monthly_rp FROM quota_profile_plans WHERE profile_id = ?1`)
    .bind(profile.id)
    .all<{ plan_id: string; monthly_rp: number | null }>();
  const monthlyRp: Record<string, number | null> = {};
  for (const row of ceilingRows.results) monthlyRp[row.plan_id] = row.monthly_rp;

  const planned = await planCatalogMaterializationForQuota(
    db,
    {
      profileId: profile.id,
      effectiveFrom: profile.effectiveFrom,
      rpPerCredit: profile.rpPerCredit,
      byokRateBps: profile.byokRateBps,
      monthlyRp,
    },
    now,
    "profile-boundary",
  );
  if (planned.statements.length === 0) return { profileId: profile.id, versions: [] };

  const results = await db.batch(planned.statements);
  const changed = planned.versions.filter(
    (_, index) => (results[index * 2]?.meta.changes ?? 0) > 0,
  );
  return { profileId: profile.id, versions: changed };
}

/** The covering catalog version for every plan at `at`, including NULL prices. */
export async function listCoveringCatalogVersions(
  db: D1Like,
  at: string,
): Promise<CoveringCatalogVersion[]> {
  const instant = normalizeRfc3339(at);
  if (instant === undefined) {
    throw new Error(`billing catalog needs an RFC3339 instant, got '${at}'`);
  }
  const rows = await db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM billing_catalog_versions v
        WHERE v.effective_from = (
          SELECT MAX(v2.effective_from) FROM billing_catalog_versions v2
           WHERE v2.plan_id = v.plan_id AND v2.effective_from <= ?1
        )
        ORDER BY v.plan_id ASC`,
    )
    .bind(instant)
    .all<CatalogRow>();
  return rows.results.map((row) => ({
    planId: row.plan_id,
    catalogVersionId: row.id,
    effectiveFrom: row.effective_from,
    priceCents: row.price_cents,
    includedCreditMicros: row.included_credit_micros,
    creditsUnlimited: row.credits_unlimited !== 0,
    rpPerCredit: row.rp_per_credit,
    byokRateBps: row.byok_rate_bps,
  }));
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

/** One plan as the tenant catalog quotes it: its name plus its frozen terms. */
export type BillingCatalogQuote = {
  planId: string;
  name: string;
  catalogVersion: BillingCatalogVersion;
};

/**
 * The sold plans, each quoted from its PUBLISHED covering snapshot at `at`.
 *
 * A tenant catalog read never creates commercial authority: only an accepted
 * catalog snapshot (or a paid event path) writes a snapshot. A sellable plan
 * without a covering snapshot, or whose covering snapshot carries a NULL price
 * (including an inactive catalog state), is omitted — writing a first snapshot
 * here would freeze a plan before publication. The plan row's own
 * `monthly_price_cents` is not the sale predicate: a first inactive snapshot
 * freezes it NULL, and a later active snapshot makes the plan sellable again.
 * The operator-only tier has no sold seat cap and is never a catalog plan.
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
        WHERE included_members IS NOT NULL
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
 * `null` covers the catalog-only `free` plan (it never starts a paid provider
 * checkout), an unknown id, the operator-only tier, a plan with no covering
 * snapshot, and a covering snapshot with a NULL price — nothing is written, so
 * an unpublished, inactive, or unpriced plan is never frozen by a checkout
 * attempt. A plan whose first inactive snapshot froze `plans` NULL can still
 * become sellable through a newer active snapshot.
 */
export async function quoteBillingPlan(
  db: D1Like,
  planId: string,
  at: string,
): Promise<BillingCatalogVersion | null> {
  if (planId === FREE_PLAN_ID) return null;
  const sellable = await db
    .prepare(
      `SELECT 1 AS sellable FROM plans
        WHERE id = ?1 AND included_members IS NOT NULL`,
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

/** One plan as the signed inbound catalog webhook supplies it. */
export type BillingCatalogPlanInput = {
  planId: string;
  sku: string;
  priceCents: number | null;
  currency: "USD";
  billingPeriod: "month" | "year" | "one_time";
  active: boolean;
};

/** One Top-Up pack as the signed inbound catalog webhook supplies it. */
export type BillingCatalogPackInput = {
  packId: string;
  sku: string;
  priceCents: number | null;
  currency: "USD";
  billingPeriod: "one_time";
  active: boolean;
};

/** One complete signed catalog snapshot delivered to the inbound webhook. */
export type BillingCatalogSnapshotInput = {
  version?: 1;
  generatedAt: string;
  /** Deployment-mode stamp; not part of the canonical payload digest. */
  livemode?: boolean;
  plans: readonly BillingCatalogPlanInput[];
  /** Additive Top-Up packs; omitted keeps the legacy subscription-only digest. */
  packs?: readonly BillingCatalogPackInput[];
};

export type BillingCatalogApplyOutcome =
  | {
      kind: "applied";
      generatedAt: string;
      applied: number;
      unchanged: number;
      ignored: string[];
      catalogVersions: Record<string, string>;
      packVersions?: Record<string, string>;
      ignoredPacks?: string[];
    }
  | {
      kind: "replay";
      generatedAt: string;
      applied: 0;
      unchanged: number;
      ignored: string[];
      catalogVersions: Record<string, string>;
      packVersions?: Record<string, string>;
      ignoredPacks?: string[];
    }
  | { kind: "stale" }
  | { kind: "conflict" }
  | { kind: "future_clock" };

function canonicalCatalogSnapshot(snapshot: BillingCatalogSnapshotInput): string {
  const plans = [...snapshot.plans]
    .map((plan) => ({
      planId: plan.planId,
      sku: plan.sku,
      priceCents: plan.priceCents,
      currency: plan.currency,
      billingPeriod: plan.billingPeriod,
      active: plan.active,
    }))
    .sort((a, b) => (a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0));
  // The `packs` key is added only when the sender included it, so every
  // subscription-only snapshot keeps its historical digest bytes verbatim.
  const packs =
    snapshot.packs === undefined
      ? undefined
      : [...snapshot.packs]
          .map((pack) => ({
            packId: pack.packId,
            sku: pack.sku,
            priceCents: pack.priceCents,
            currency: pack.currency,
            billingPeriod: pack.billingPeriod,
            active: pack.active,
          }))
          .sort((a, b) => (a.packId < b.packId ? -1 : a.packId > b.packId ? 1 : 0));
  return JSON.stringify({
    version: snapshot.version ?? 1,
    generatedAt: snapshot.generatedAt,
    plans,
    ...(packs === undefined ? {} : { packs }),
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Pack-level terms frozen by Wire 1: price from the gateway, rest from the pack row. */
type PackTerms = {
  priceCents: number | null;
  creditMicros: number;
  maxQuantity: number;
};

function samePackTerms(row: BillingTopupCatalogVersion, terms: PackTerms): boolean {
  return (
    row.priceCents === terms.priceCents &&
    row.creditMicros === terms.creditMicros &&
    row.maxQuantity === terms.maxQuantity
  );
}

/** The in-batch insert for one immutable pack snapshot, guarded on the sync state. */
function guardedPackInsertStatement(
  db: D1Like,
  packId: string,
  instant: string,
  terms: PackTerms,
  nowIso: string,
  expected: SyncExpectation,
): D1StatementLike {
  const guard = syncGuardSql(expected, 8);
  return db
    .prepare(
      `INSERT INTO billing_topup_catalog_versions (
         id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
       )
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
        WHERE ${guard.sql}
       ON CONFLICT (pack_id, effective_from) DO NOTHING`,
    )
    .bind(
      `${packId}:${instant}`,
      packId,
      instant,
      terms.priceCents,
      terms.creditMicros,
      terms.maxQuantity,
      nowIso,
      ...guard.binds,
    );
}

/**
 * Abort the batch when a concurrent writer landed a differing snapshot for this
 * `(pack_id, effective_from)`. A moved sync state no-ops the fence so the CAS
 * retries against fresh authority.
 */
function packSyncFenceStatement(
  db: D1Like,
  packId: string,
  instant: string,
  terms: PackTerms,
  nowIso: string,
  expected: SyncExpectation,
): D1StatementLike {
  const guard = syncGuardSql(expected, 7);
  return db
    .prepare(
      `INSERT INTO billing_topup_catalog_versions (
         id, pack_id, effective_from, credit_micros, max_quantity, created_at
       )
       SELECT v.id, ?1, 'preview-stale-guard', 1, 1, ?3
         FROM billing_topup_catalog_versions v
        WHERE v.pack_id = ?1 AND v.effective_from = ?2
          AND ${guard.sql}
          AND (v.price_cents IS NOT ?4
            OR v.credit_micros IS NOT ?5
            OR v.max_quantity IS NOT ?6)`,
    )
    .bind(
      packId,
      instant,
      nowIso,
      terms.priceCents,
      terms.creditMicros,
      terms.maxQuantity,
      ...guard.binds,
    );
}

function sameCatalogTerms(row: CatalogRow, terms: CatalogTerms): boolean {
  return (
    row.price_cents === terms.priceCents &&
    row.included_members === terms.includedMembers &&
    row.apps_per_workspace === terms.appsPerWorkspace &&
    (row.shared_bot_allowed !== 0) === terms.sharedBotAllowed &&
    sameQuotaTerms(row, terms)
  );
}

async function readPlanRow(db: D1Like, planId: string): Promise<PlanRow | null> {
  return db
    .prepare(
      `SELECT id, monthly_price_cents, included_members, apps_per_workspace, shared_bot_allowed
         FROM plans WHERE id = ?1`,
    )
    .bind(planId)
    .first<PlanRow>();
}

const SYNC_CAS_ATTEMPTS = 8;

type SyncExpectation =
  | { kind: "absent" }
  | { kind: "present"; generatedAt: string; payloadDigest: string };

function syncGuardSql(
  expected: SyncExpectation,
  nextParam: number,
): { sql: string; binds: string[] } {
  if (expected.kind === "absent") {
    return {
      sql: "NOT EXISTS (SELECT 1 FROM billing_catalog_sync WHERE id = 'catalog')",
      binds: [],
    };
  }
  return {
    sql: `EXISTS (SELECT 1 FROM billing_catalog_sync
                   WHERE id = 'catalog' AND generated_at = ?${nextParam}
                     AND payload_digest = ?${nextParam + 1})`,
    binds: [expected.generatedAt, expected.payloadDigest],
  };
}

function guardedSnapshotInsertStatement(
  db: D1Like,
  planId: string,
  instant: string,
  terms: CatalogTerms,
  nowIso: string,
  expected: SyncExpectation,
): D1StatementLike {
  const guard = syncGuardSql(expected, 13);
  return db
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members,
         apps_per_workspace, shared_bot_allowed, included_credit_micros,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       )
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
        WHERE ${guard.sql}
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
      ...guard.binds,
    );
}

/**
 * Abort the batch when a concurrent writer already materialized a row at this
 * `(plan_id, effective_from)` with different terms. The guard runs against the
 * same expected sync state, so a moved sync state no-ops the fence and lets the
 * CAS retry instead of reporting a false conflict. A differing row reuses its
 * own primary-key id, so the insert aborts the whole batch.
 */
function catalogSyncFenceStatement(
  db: D1Like,
  planId: string,
  instant: string,
  terms: CatalogTerms,
  nowIso: string,
  expected: SyncExpectation,
): D1StatementLike {
  const guard = syncGuardSql(expected, 12);
  return db
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, included_members, shared_bot_allowed,
         credits_unlimited, rp_per_credit, byok_rate_bps, created_at
       )
       SELECT v.id, ?1, 'preview-stale-guard', 0, 0, 1, 1, 0, ?3
         FROM billing_catalog_versions v
        WHERE v.plan_id = ?1 AND v.effective_from = ?2
          AND ${guard.sql}
          AND (v.price_cents IS NOT ?4
            OR v.included_members IS NOT ?5
            OR v.apps_per_workspace IS NOT ?6
            OR v.shared_bot_allowed IS NOT ?7
            OR v.included_credit_micros IS NOT ?8
            OR v.credits_unlimited IS NOT ?9
            OR v.rp_per_credit IS NOT ?10
            OR v.byok_rate_bps IS NOT ?11)`,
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
      ...guard.binds,
    );
}

/**
 * Apply one signed catalog snapshot from the deployment-private gateway.
 *
 * The newest accepted `generatedAt` and its canonical payload digest pin the
 * sync state, so an older snapshot is stale, an identical replay is a no-op
 * and a same-instant different snapshot is a conflict. Accepted plan changes
 * append immutable `billing_catalog_versions` rows carrying the plan's own
 * (Inspector-owned) terms merged with the quota terms in force at that
 * instant; an inactive plan freezes a NULL price, and unknown or operator-only
 * plans are reported as ignored instead of inventing a snapshot.
 *
 * Every plan statement is guarded by the sync state read before the batch, and
 * the CAS sync write runs last. If another writer landed in between, all
 * guarded writes are no-ops and the zero-change CAS retries from a fresh read
 * instead of publishing a watermark computed from stale authority.
 */
export async function applyBillingCatalogSnapshot(
  db: D1Like,
  snapshot: BillingCatalogSnapshotInput,
  now: Date = new Date(),
): Promise<BillingCatalogApplyOutcome> {
  const generatedAt = snapshot.generatedAt;
  const nowIso = now.toISOString();
  if (Date.parse(generatedAt) - now.getTime() > BILLING_CATALOG_MAX_FUTURE_SKEW_MS) {
    return { kind: "future_clock" };
  }
  const payloadDigest = await sha256Hex(canonicalCatalogSnapshot(snapshot));

  for (let attempt = 0; attempt < SYNC_CAS_ATTEMPTS; attempt += 1) {
    const sync = await db
      .prepare("SELECT generated_at, payload_digest FROM billing_catalog_sync WHERE id = 'catalog'")
      .first<{ generated_at: string; payload_digest: string }>();
    if (sync !== null) {
      if (generatedAt < sync.generated_at) return { kind: "stale" };
      if (generatedAt === sync.generated_at) {
        if (payloadDigest !== sync.payload_digest) return { kind: "conflict" };
        const ignored: string[] = [];
        const catalogVersions: Record<string, string> = {};
        let unchanged = 0;
        for (const plan of snapshot.plans) {
          const planRow = await readPlanRow(db, plan.planId);
          if (planRow === null || planRow.included_members === null) {
            ignored.push(plan.planId);
            continue;
          }
          const covering = await coveringSnapshot(db, plan.planId, generatedAt);
          catalogVersions[plan.planId] = covering?.id ?? snapshotId(plan.planId, generatedAt);
          unchanged += 1;
        }
        const packVersions: Record<string, string> = {};
        const ignoredPacks: string[] = [];
        for (const pack of snapshot.packs ?? []) {
          const packRow = await readTopupPack(db, pack.packId);
          if (packRow === null || !packRow.active) {
            ignoredPacks.push(pack.packId);
            continue;
          }
          const covering = await coveringTopupCatalogVersion(db, pack.packId, generatedAt);
          packVersions[pack.packId] = covering?.id ?? `${pack.packId}:${generatedAt}`;
          unchanged += 1;
        }
        return {
          kind: "replay",
          generatedAt,
          applied: 0,
          unchanged,
          ignored,
          catalogVersions,
          ...(Object.keys(packVersions).length > 0 ? { packVersions } : {}),
          ...(ignoredPacks.length > 0 ? { ignoredPacks } : {}),
        };
      }
    }

    const expected: SyncExpectation =
      sync === null
        ? { kind: "absent" }
        : {
            kind: "present",
            generatedAt: sync.generated_at,
            payloadDigest: sync.payload_digest,
          };
    const ignored: string[] = [];
    const catalogVersions: Record<string, string> = {};
    const packVersions: Record<string, string> = {};
    const ignoredPacks: string[] = [];
    const statements: D1StatementLike[] = [];
    let applied = 0;
    let unchanged = 0;

    for (const plan of snapshot.plans) {
      const planRow = await readPlanRow(db, plan.planId);
      if (planRow === null || planRow.included_members === null) {
        ignored.push(plan.planId);
        continue;
      }
      const effectivePrice = plan.active ? plan.priceCents : null;
      const planTerms: PlanTerms = {
        priceCents: effectivePrice,
        includedMembers: planRow.included_members,
        appsPerWorkspace: appCap(planRow),
        sharedBotAllowed: planRow.shared_bot_allowed !== 0,
      };
      const terms: CatalogTerms = {
        ...planTerms,
        ...(await deriveQuotaTerms(db, plan.planId, generatedAt)),
      };
      const covering = await coveringSnapshot(db, plan.planId, generatedAt);
      if (covering !== null && covering.effective_from === generatedAt) {
        if (!sameCatalogTerms(covering, terms)) return { kind: "conflict" };
        catalogVersions[plan.planId] = covering.id;
        unchanged += 1;
        continue;
      }
      if (covering !== null && sameCatalogTerms(covering, terms)) {
        catalogVersions[plan.planId] = covering.id;
        unchanged += 1;
        continue;
      }
      applied += 1;
      catalogVersions[plan.planId] = snapshotId(plan.planId, generatedAt);
      if (!(await hasAnySnapshot(db, plan.planId))) {
        const guard = syncGuardSql(expected, 3);
        statements.push(
          db
            .prepare(
              `UPDATE plans SET monthly_price_cents = ?2
                WHERE id = ?1
                  AND NOT EXISTS (SELECT 1 FROM billing_catalog_versions WHERE plan_id = ?1)
                  AND ${guard.sql}`,
            )
            .bind(plan.planId, effectivePrice, ...guard.binds),
        );
      }
      statements.push(
        guardedSnapshotInsertStatement(db, plan.planId, generatedAt, terms, nowIso, expected),
        catalogSyncFenceStatement(db, plan.planId, generatedAt, terms, nowIso, expected),
      );
    }

    for (const pack of snapshot.packs ?? []) {
      const packRow = await readTopupPack(db, pack.packId);
      if (packRow === null || !packRow.active) {
        ignoredPacks.push(pack.packId);
        continue;
      }
      const terms: PackTerms = {
        priceCents: pack.active ? pack.priceCents : null,
        creditMicros: packRow.creditMicros,
        maxQuantity: packRow.maxQuantity,
      };
      const covering = await coveringTopupCatalogVersion(db, pack.packId, generatedAt);
      if (covering !== null && covering.effectiveFrom === generatedAt) {
        if (!samePackTerms(covering, terms)) return { kind: "conflict" };
        packVersions[pack.packId] = covering.id;
        unchanged += 1;
        continue;
      }
      if (covering !== null && samePackTerms(covering, terms)) {
        packVersions[pack.packId] = covering.id;
        unchanged += 1;
        continue;
      }
      applied += 1;
      packVersions[pack.packId] = `${pack.packId}:${generatedAt}`;
      statements.push(
        guardedPackInsertStatement(db, pack.packId, generatedAt, terms, nowIso, expected),
        packSyncFenceStatement(db, pack.packId, generatedAt, terms, nowIso, expected),
      );
    }

    const packFields = {
      ...(Object.keys(packVersions).length > 0 ? { packVersions } : {}),
      ...(ignoredPacks.length > 0 ? { ignoredPacks } : {}),
    };

    if (applied === 0 && unchanged === 0) {
      return {
        kind: "applied",
        generatedAt,
        applied: 0,
        unchanged: 0,
        ignored,
        catalogVersions,
        ...packFields,
      };
    }

    const casStatement =
      expected.kind === "absent"
        ? db
            .prepare(
              `INSERT INTO billing_catalog_sync (id, generated_at, payload_digest, received_at)
               VALUES ('catalog', ?1, ?2, ?3)
               ON CONFLICT (id) DO NOTHING`,
            )
            .bind(generatedAt, payloadDigest, nowIso)
        : db
            .prepare(
              `UPDATE billing_catalog_sync
                  SET generated_at = ?1, payload_digest = ?2, received_at = ?3
                WHERE id = 'catalog' AND generated_at = ?4 AND payload_digest = ?5`,
            )
            .bind(generatedAt, payloadDigest, nowIso, expected.generatedAt, expected.payloadDigest);
    statements.push(casStatement);

    let casChanges = 0;
    try {
      const results = await db.batch(statements);
      casChanges = results[results.length - 1]?.meta.changes ?? 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("billing_catalog_sync_stale")) return { kind: "stale" };
      if (message.includes("billing_catalog_sync_conflict")) return { kind: "conflict" };
      if (
        /UNIQUE constraint failed: billing_catalog_versions\.id/i.test(message) ||
        /PRIMARY KEY constraint failed: billing_catalog_versions/i.test(message) ||
        /UNIQUE constraint failed: billing_topup_catalog_versions/i.test(message) ||
        /PRIMARY KEY constraint failed: billing_topup_catalog_versions/i.test(message)
      ) {
        return { kind: "conflict" };
      }
      throw error;
    }
    if (casChanges > 0) {
      return {
        kind: "applied",
        generatedAt,
        applied,
        unchanged,
        ignored,
        catalogVersions,
        ...packFields,
      };
    }
  }
  throw new Error(
    `billing catalog sync contention: could not commit ${generatedAt} after ${SYNC_CAS_ATTEMPTS} attempts`,
  );
}
