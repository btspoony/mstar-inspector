import { describe, expect, test } from "bun:test";
import { BILLING_EVENT_VERSION } from "../../src/contracts/billing";
import { parseBillingEvent } from "../../src/contracts/billing-wire";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  applyBillingEvent,
  applyOperatorCreditGrant,
  applyDueBillingEvents,
  applyOperatorPlanOverride,
  isBillingAllocationRace,
  workspaceRetirementBillingStatements,
  type BillingEventOutcome,
} from "../../src/store/billing-events";
import { setWorkspacePlan } from "../../src/admin/workspaces";
import { deleteWorkspace } from "../../src/dashboard/workspace-store";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";
import { creditDebitStatements, expireCreditLots, readCreditBalance } from "../../src/store/billing-credits";
import {
  creditEntitlementRefusal,
  creditEntitlementSql,
  readActiveSubscription,
} from "../../src/store/billing-entitlement";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import {
  readWorkspaceBillingProjection,
  rebuildWorkspaceBillingProjection,
} from "../../src/store/billing-projection";

// Fixed instants: migration 0121 seeds a quota version from the database clock,
// so the fixture removes it and the profile in force is the one 0063 wrote.
const AT = "2026-12-05T00:00:00.000Z";
const NOW = new Date(AT);
const PERIOD_END = "2027-01-05T00:00:00.000Z";
const NEXT_END = "2027-02-05T00:00:00.000Z";
const WORKSPACE = "default";
/** Pro's included allowance: 20 000 RP at 20 RP per Credit (0063's seed). */
const INCLUDED_MICROS = 1_000_000_000;

function db(): TestD1 {
  const database = createMigratedTestD1();
  database.raw.prepare("DELETE FROM quota_profile_plans WHERE profile_id = 'quota-v2-large-base'").run();
  database.raw.prepare("DELETE FROM quota_profiles WHERE id = 'quota-v2-large-base'").run();
  return database;
}

function started(
  overrides: {
    sourceEventId?: string;
    sequence?: number;
    type?: "subscription.started" | "subscription.renewed";
    subscriptionRef?: string;
    workspaceId?: string;
    planId?: string;
    periodStart?: string;
    periodEnd?: string;
  } = {},
): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? "evt-1",
    workspaceId: overrides.workspaceId ?? WORKSPACE,
    sequence: overrides.sequence ?? 1,
    type: overrides.type ?? "subscription.started",
    occurredAt: AT,
    effectiveAt: AT,
    payload: {
      subscriptionRef: overrides.subscriptionRef ?? "sub-1",
      planId: overrides.planId ?? "pro",
      periodStart: overrides.periodStart ?? AT,
      periodEnd: overrides.periodEnd ?? PERIOD_END,
    },
  };
}

/** A live workspace row for a second tenant. */
function seedWorkspace(database: TestD1, workspaceId: string): void {
  database.raw
    .prepare("INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)")
    .run(workspaceId, workspaceId, workspaceId, AT);
}

/** A quota profile publishing a Pro ceiling of 20 000 RP at `rpPerCredit`. */
function seedQuotaProfile(
  database: TestD1,
  id: string,
  version: number,
  effectiveFrom: string,
  rpPerCredit: number,
): void {
  database.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES (?, ?, ?, 1, 2, 6, ?, 500, NULL, ?, 'test')`,
    )
    .run(id, version, effectiveFrom, rpPerCredit, AT);
  database.raw
    .prepare("INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES (?, 'pro', 20000)")
    .run(id);
}

function lifecycle(
  type: "subscription.canceled" | "subscription.past_due" | "subscription.recovered" | "subscription.expired",
  overrides: { sourceEventId?: string; sequence?: number; effectiveAt?: string } = {},
): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? `evt-${type}`,
    workspaceId: WORKSPACE,
    sequence: overrides.sequence ?? 2,
    type,
    occurredAt: overrides.effectiveAt ?? AT,
    effectiveAt: overrides.effectiveAt ?? AT,
    payload: { subscriptionRef: "sub-1" },
  };
}

function refund(
  overrides: {
    sourceEventId?: string;
    sequence?: number;
    subscriptionRef?: string;
    periodStart?: string;
    refundId?: string;
    kind?: "full" | "partial";
    amountCents?: number;
    cumulativeAmountCents?: number;
  } = {},
): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? "evt-refund-1",
    workspaceId: WORKSPACE,
    sequence: overrides.sequence ?? 3,
    type: "subscription.refunded",
    occurredAt: AT,
    effectiveAt: AT,
    payload: {
      subscriptionRef: overrides.subscriptionRef ?? "sub-1",
      periodStart: overrides.periodStart ?? AT,
      refundId: overrides.refundId ?? overrides.sourceEventId ?? "ref-1",
      kind: overrides.kind ?? "full",
      amountCents: overrides.amountCents ?? 2000,
      cumulativeAmountCents: overrides.cumulativeAmountCents ?? 2000,
    },
  };
}

/** The ledger id a revocation of `lotId` by this delivery must carry. */
function revocationId(source: string, sourceEventId: string, lotId: string): string {
  return `revoke:${source.length}:${source}:${sourceEventId.length}:${sourceEventId}:${lotId}`;
}

function applyOn(
  db: D1Like,
  event: Record<string, unknown>,
  options: { actorLogin?: string; now?: Date } = {},
): Promise<BillingEventOutcome> {
  return applyBillingEvent(
    db,
    { event, ...(options.actorLogin === undefined ? {} : { actorLogin: options.actorLogin }) },
    options.now ?? NOW,
  );
}

type SubscriptionFacts = {
  plan_id: string;
  status: string;
  subscription_ref: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  payment_status: string;
  grace_until: string | null;
  refunded_cents: number;
};
type LotFacts = { id: string; source: string; remaining_micros: number };
type EntryFacts = { id: string; lot_id: string | null; kind: string; amount_micros: number };
type InboxFacts = { source_event_id: string; sequence: number; outcome: string };
type AuditFacts = { action: string; detail_json: string | null };

/** The stored facts, so a refusal can be proven to have written nothing. */
/**
 * The admission decision for one pinned period at `at`, from BOTH the read rule
 * and the write-batch SQL predicate, so a durable boundary cannot silently
 * disagree about a preserved dunning deadline.
 */
async function admissionAt(
  database: TestD1,
  pins: { periodStart: string; subscriptionRef: string; catalogVersionId: string },
  at: string,
): Promise<{ read: string | null; sql: number }> {
  const read = creditEntitlementRefusal(await readActiveSubscription(database, WORKSPACE), pins, at);
  const expression = creditEntitlementSql({
    workspace: "?1",
    at: "?2",
    freePlan: "?3",
    periodStart: "?4",
    subscriptionRef: "?5",
    catalogVersionId: "?6",
  });
  const row = database.raw
    .query<{ admitted: number }, [string, string, string, string, string, string]>(
      `SELECT ${expression} AS admitted`,
    )
    .get(WORKSPACE, at, "free", pins.periodStart, pins.subscriptionRef, pins.catalogVersionId);
  return { read, sql: row?.admitted ?? 0 };
}

/** The catalog snapshot the live subscription row is pinned to. */
function liveCatalogId(database: TestD1): string {
  return database.raw
    .query<{ catalog_version_id: string }, [string]>(
      "SELECT catalog_version_id FROM workspace_subscriptions WHERE workspace_id = ?",
    )
    .get(WORKSPACE)!.catalog_version_id;
}

function factsOf(db: TestD1): {
  subscription(): SubscriptionFacts | null;
  lots(): LotFacts[];
  entries(): EntryFacts[];
  inbox(): InboxFacts[];
  audit(): AuditFacts[];
  count(sql: string): number;
} {
  return {
    subscription: () =>
      db.raw
        .query<SubscriptionFacts, [string]>(
          `SELECT plan_id, status, subscription_ref, current_period_start, current_period_end,
                  cancel_at_period_end, payment_status, grace_until, refunded_cents
             FROM workspace_subscriptions WHERE workspace_id = ?`,
        )
        .get(WORKSPACE),
    lots: () =>
      db.raw
        .query<LotFacts, [string]>(
          "SELECT id, source, remaining_micros FROM billing_credit_lots WHERE workspace_id = ? ORDER BY id",
        )
        .all(WORKSPACE),
    entries: () =>
      db.raw
        .query<EntryFacts, [string]>(
          "SELECT id, lot_id, kind, amount_micros FROM billing_credit_entries WHERE workspace_id = ? ORDER BY id",
        )
        .all(WORKSPACE),
    inbox: () =>
      db.raw
        .query<InboxFacts, [string]>(
          "SELECT source_event_id, sequence, outcome FROM billing_events WHERE workspace_id = ? ORDER BY sequence",
        )
        .all(WORKSPACE),
    audit: () =>
      db.raw.query<AuditFacts, []>("SELECT action, detail_json FROM platform_audit_events ORDER BY rowid").all(),
    count: (sql) => (db.raw.prepare(sql).get() as { n: number }).n,
  };
}

/**
 * The projection's live balance: the read model every display surface uses.
 * Asserting on it (not only on lot rows) is what proves an event changed — or
 * did not change — the balance a tenant actually has.
 */
async function liveBalance(database: TestD1): Promise<{ balanceMicros: number; includedRemainingMicros: number }> {
  const stored = await readWorkspaceBillingProjection(database, WORKSPACE);
  if (stored === null) throw new Error("the projection was not written");
  return { balanceMicros: stored.balanceMicros, includedRemainingMicros: stored.includedRemainingMicros };
}

describe("the canonical inbox is idempotent and ordered", () => {
  test("an identical replay is a duplicate that mints no second grant", async () => {
    const database = db();
    const facts = factsOf(database);

    expect(await applyOn(database, started())).toEqual({
      kind: "applied",
      sequence: 1,
      type: "subscription.started",
    });
    const afterFirst = facts.lots();
    expect(await applyOn(database, started())).toEqual({ kind: "duplicate", sequence: 1 });

    expect(facts.lots()).toEqual(afterFirst);
    expect(facts.inbox()).toEqual([{ source_event_id: "evt-1", sequence: 1, outcome: "applied" }]);
    // One period, one included grant, one grant entry.
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(1);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(1);
  });

  test("a changed payload under the same source event is a conflict and writes nothing", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const before = { subscription: facts.subscription(), lots: facts.lots() };

    expect(await applyOn(database, started({ periodEnd: NEXT_END }))).toEqual({ kind: "conflict" });

    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.inbox()).toHaveLength(1);
  });

  test("a lower sequence is recorded once as stale and cannot move state backwards", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started({ sequence: 5, subscriptionRef: "sub-new", periodEnd: NEXT_END }));

    const stale = started({ sourceEventId: "evt-old", sequence: 3, subscriptionRef: "sub-old" });
    expect(await applyOn(database, stale)).toEqual({ kind: "ignored_stale", sequence: 3 });

    expect(facts.subscription()?.subscription_ref).toBe("sub-new");
    expect(facts.subscription()?.current_period_end).toBe(NEXT_END);
    expect(facts.lots().map((lot) => lot.id)).toEqual([`subscription:${WORKSPACE}:sub-new:${AT}`]);
    expect(facts.inbox().map((row) => row.outcome)).toEqual(["ignored_stale", "applied"]);

    // The first application recorded it, so a replay is a duplicate no-op and
    // never a second inbox row.
    expect(await applyOn(database, stale)).toEqual({ kind: "duplicate", sequence: 3 });
    expect(facts.inbox()).toHaveLength(2);
  });
});

describe("event version 2 partitions the sequence by source", () => {
  test("a real comp grant between gateway sequences 1 and 2 leaves both effects applied once", async () => {
    const database = db();
    const facts = factsOf(database);

    expect(await applyOn(database, started())).toEqual({
      kind: "applied",
      sequence: 1,
      type: "subscription.started",
    });
    const granted = await applyOperatorCreditGrant(database, {
      workspaceId: WORKSPACE,
      amountMicros: 2_000_000,
      expiresAt: null,
      reason: "courtesy",
      actorLogin: "Support-Bot",
      now: AT,
    });
    expect(granted.status).toBe("applied");
    const grantId = granted.status === "applied" ? granted.grantId : "";

    // The renewal keeps its own gateway position; the operator grant cannot
    // consume or outrank it.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-renew",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
        { now: new Date(PERIOD_END) },
      ),
    ).toEqual({ kind: "applied", sequence: 2, type: "subscription.renewed" });

    expect(
      database.raw
        .query("SELECT source, sequence, outcome FROM billing_events ORDER BY source, sequence")
        .all(),
    ).toEqual([
      { source: "gateway", sequence: 1, outcome: "applied" },
      { source: "gateway", sequence: 2, outcome: "applied" },
      { source: "operator", sequence: 1, outcome: "applied" },
    ]);
    // Both fiscal effects persisted exactly once.
    expect(facts.lots()).toEqual([
      { id: `comp:${grantId}`, source: "comp", remaining_micros: 2_000_000 },
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      {
        id: `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`,
        source: "subscription",
        remaining_micros: INCLUDED_MICROS,
      },
    ]);
  });

  test("an operator sequence 1 and a gateway sequence 1 both apply", async () => {
    const database = db();
    const facts = factsOf(database);

    await applyOn(database, started());
    expect(
      await applyOperatorPlanOverride(database, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    expect(
      database.raw
        .query("SELECT source, sequence, version, outcome FROM billing_events ORDER BY source")
        .all(),
    ).toEqual([
      { source: "gateway", sequence: 1, version: 2, outcome: "applied" },
      { source: "operator", sequence: 1, version: 2, outcome: "applied" },
    ]);
    expect(facts.subscription()).toMatchObject({ plan_id: "pro", status: "active" });
  });

  test("a same-source lower sequence is stale on a free slot and a conflict on an occupied one", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started({ sequence: 5, subscriptionRef: "sub-new", periodEnd: NEXT_END }));

    // A free lower slot is recorded once and changes nothing.
    expect(
      await applyOn(database, started({ sourceEventId: "evt-old", sequence: 3, subscriptionRef: "sub-old" })),
    ).toEqual({ kind: "ignored_stale", sequence: 3 });

    // An occupied lower slot already belongs to another delivery.
    expect(
      await applyOn(
        database,
        started({ sourceEventId: "evt-occupied", sequence: 5, subscriptionRef: "sub-occupied" }),
      ),
    ).toEqual({ kind: "conflict" });
    expect(facts.inbox()).toEqual([
      { source_event_id: "evt-old", sequence: 3, outcome: "ignored_stale" },
      { source_event_id: "evt-1", sequence: 5, outcome: "applied" },
    ]);

    // Monotonicity still admits the next gateway position above the maximum.
    expect(
      await applyOn(
        database,
        started({ sourceEventId: "evt-6", sequence: 6, subscriptionRef: "sub-new", periodEnd: NEXT_END }),
        { now: new Date(PERIOD_END) },
      ),
    ).toMatchObject({ kind: "applied", sequence: 6 });
  });

  test("a version-2 duplicate and an exact version-1 replay both return their stored sequence", async () => {
    const database = db();
    await applyOn(database, started());
    expect(await applyOn(database, started())).toEqual({ kind: "duplicate", sequence: 1 });

    // A row as a release that wrote version 1 left it: replay is history, and
    // the receipt keeps the frozen position rather than re-numbering it.
    const historical = { ...started({ sourceEventId: "evt-v1", sequence: 7 }), version: 1 };
    const parsed = await parseBillingEvent(historical);
    if (!parsed.ok) throw new Error(`fixture is not canonical: ${parsed.code}/${parsed.field}`);
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, version, type, occurred_at,
           effective_at, payload, payload_hash, outcome, received_at
         ) VALUES ('gateway', 'evt-v1', ?, 7, 1, 'subscription.started', ?, ?, ?, ?, 'applied', ?)`,
      )
      .run(
        WORKSPACE,
        AT,
        AT,
        JSON.stringify(parsed.event.payload),
        parsed.payloadHash,
        AT,
      );
    expect(
      database.raw
        .prepare("SELECT version FROM billing_events WHERE source = 'gateway' AND source_event_id = 'evt-v1'")
        .get(),
    ).toEqual({ version: 1 });

    expect(await applyOn(database, historical)).toEqual({ kind: "duplicate", sequence: 7 });
  });

  test("a previously unseen version-1 event is rejected without a row", async () => {
    const database = db();
    const facts = factsOf(database);
    expect(await applyOn(database, { ...started({ sourceEventId: "evt-unseen", sequence: 3 }), version: 1 })).toEqual({
      kind: "rejected",
      code: "version",
      field: "version",
    });
    expect(facts.inbox()).toEqual([]);
  });

  test("a failed local allocation rolls the counter back so the next write has no gap", async () => {
    const database = db();
    const nearLimit = Number.MAX_SAFE_INTEGER - 100;
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('lot-near-limit', 'default', 'comp', ?, ?, NULL, 1, NULL, NULL, ?)`,
      )
      .run(nearLimit, nearLimit, AT);

    expect(
      await applyOperatorCreditGrant(database, {
        workspaceId: WORKSPACE,
        amountMicros: 200,
        expiresAt: null,
        reason: "would overflow",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({
      status: "refused",
      reason: "the grant would push the workspace Credit balance outside the safe-integer domain",
    });
    // The allocation and every effect rolled back together.
    expect(
      database.raw
        .prepare(
          "SELECT COUNT(*) AS n FROM billing_event_sequence_counters WHERE workspace_id = ? AND source = 'operator'",
        )
        .get(WORKSPACE),
    ).toEqual({ n: 0 });
    expect(factsOf(database).inbox()).toEqual([]);

    database.raw.prepare("DELETE FROM billing_credit_lots WHERE id = 'lot-near-limit'").run();
    const granted = await applyOperatorCreditGrant(database, {
      workspaceId: WORKSPACE,
      amountMicros: 1_000,
      expiresAt: null,
      reason: "after the rollback",
      actorLogin: "Support-Bot",
      now: AT,
    });
    expect(granted.status).toBe("applied");
    expect(database.raw.prepare("SELECT sequence FROM billing_events WHERE source = 'operator'").get()).toEqual({
      sequence: 1,
    });
    expect(
      database.raw
        .prepare(
          "SELECT next_sequence FROM billing_event_sequence_counters WHERE workspace_id = ? AND source = 'operator'",
        )
        .get(WORKSPACE),
    ).toEqual({ next_sequence: 2 });
  });
});

describe("the subscription state machine derives grants and revocations", () => {
  test("a renewal grants the new period and expires the closed period's unused allowance", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    const renewed = await applyOn(
      database,
      started({
        sourceEventId: "evt-renew",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );
    expect(renewed).toEqual({ kind: "applied", sequence: 2, type: "subscription.renewed" });

    expect(facts.lots()).toEqual([
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`, source: "subscription", remaining_micros: INCLUDED_MICROS },
    ]);
    expect(facts.entries().filter((entry) => entry.kind === "expire").map((entry) => entry.lot_id)).toEqual([
      `subscription:${WORKSPACE}:sub-1:${AT}`,
    ]);
    expect(facts.subscription()?.current_period_start).toBe(PERIOD_END);
  });

  test("cancellation keeps the subscription active through the paid period", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    expect(await applyOn(database, lifecycle("subscription.canceled"))).toEqual({
      kind: "applied",
      sequence: 2,
      type: "subscription.canceled",
    });

    expect(facts.subscription()).toMatchObject({ status: "active", cancel_at_period_end: 1 });
    expect(facts.lots()[0]?.remaining_micros).toBe(INCLUDED_MICROS);
  });

  test("past_due pins the configured grace and recovery clears it", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('billing.past_due_grace_hours', '24', ?)",
      )
      .run(AT);
    await applyOn(database, started());

    await applyOn(database, lifecycle("subscription.past_due", { effectiveAt: "2026-12-06T00:00:00.000Z" }));
    expect(facts.subscription()).toMatchObject({
      status: "active",
      payment_status: "past_due",
      grace_until: "2026-12-07T00:00:00.000Z",
    });

    await applyOn(database, lifecycle("subscription.recovered", { sourceEventId: "evt-recovered", sequence: 3 }));
    expect(facts.subscription()).toMatchObject({ payment_status: "current", grace_until: null });
  });

  /**
   * Paired with the gateway's public projection.
   *
   * These envelopes are byte-for-byte the shape the gateway emits for "period B
   * is dunned, period C pays while B is still outstanding" and for "B finally
   * pays". The gateway asserts that shape in
   * `payment-gateway/tests/contracts/public-billing-events.test.ts`; here
   * the same rows go through the real intake, so the consumer transitions —
   * grace deadline, stale period, reference matching — are proven against the
   * code that runs in production rather than a model of it.
   */
  describe("paired with the gateway's public projection", () => {
    const B_START = "2027-01-05T00:00:00.000Z";
    const B_END = "2027-02-05T00:00:00.000Z";
    const B_DUNNED_AT = "2027-01-06T00:00:00.000Z";
    const C_START = "2027-02-05T00:00:00.000Z";
    const C_END = "2027-03-05T00:00:00.000Z";
    const C_PAID_AT = "2027-02-07T00:00:00.000Z";
    const B_PAID_AT = "2027-02-10T00:00:00.000Z";
    const B_GRACE_UNTIL = "2027-01-08T00:00:00.000Z";

    function gatewayEvent(input: {
      sourceEventId: string;
      sequence: number;
      type: string;
      occurredAt: string;
      effectiveAt: string;
      payload: Record<string, unknown>;
    }): Record<string, unknown> {
      return { version: BILLING_EVENT_VERSION, source: "gateway", workspaceId: WORKSPACE, ...input };
    }

    function withGrace(database: TestD1): TestD1 {
      database.raw
        .prepare(
          "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('billing.past_due_grace_hours', '48', ?)",
        )
        .run(AT);
      return database;
    }

    async function dunnedThenCPaid(database: TestD1): Promise<void> {
      const facts = factsOf(database);
      await applyOn(database, started());
      expect(
        await applyOn(
          database,
          gatewayEvent({
            sourceEventId: "evt-past-due-b",
            sequence: 2,
            type: "subscription.past_due",
            occurredAt: B_DUNNED_AT,
            effectiveAt: B_DUNNED_AT,
            payload: { subscriptionRef: "sub-1" },
          }),
        ),
      ).toMatchObject({ kind: "applied" });
      expect(facts.subscription()).toMatchObject({
        payment_status: "past_due",
        grace_until: B_GRACE_UNTIL,
      });

      // C pays while B is still unrecovered. The period boundary carries the
      // dunning forward in the SAME batch — no follow-up delivery is needed to
      // keep the admission state.
      expect(
        await applyOn(
          database,
          gatewayEvent({
            sourceEventId: "evt-renewed-c",
            sequence: 3,
            type: "subscription.renewed",
            occurredAt: C_PAID_AT,
            effectiveAt: C_START,
            payload: { subscriptionRef: "sub-1", planId: "pro", periodStart: C_START, periodEnd: C_END },
          }),
          { now: new Date(C_PAID_AT) },
        ),
      ).toMatchObject({ kind: "applied" });
      expect(facts.subscription()).toMatchObject({
        current_period_start: C_START,
        payment_status: "past_due",
        grace_until: B_GRACE_UNTIL,
      });
    }

    test("paying C leaves B dunned with its ORIGINAL grace deadline", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await dunnedThenCPaid(database);

      expect(facts.subscription()).toMatchObject({
        payment_status: "past_due",
        grace_until: B_GRACE_UNTIL,
      });
      // C's allowance was granted even though the subscription stays dunned.
      expect(facts.lots().map((lot) => lot.id)).toContain(`subscription:${WORKSPACE}:sub-1:${C_START}`);
    });

    test("C's period does not lift the expired dunning: admission stays refused", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await dunnedThenCPaid(database);

      // B's 48-hour grace ended on 2027-01-08; C paid on 2027-02-07.
      const pins = {
        periodStart: C_START,
        subscriptionRef: "sub-1",
        catalogVersionId: liveCatalogId(database),
      };
      expect(await admissionAt(database, pins, C_PAID_AT)).toEqual({
        read: "not-entitled",
        sql: 0,
      });
      // Judging it changed nothing: the durable state is still B's dunning.
      expect(facts.subscription()).toMatchObject({
        payment_status: "past_due",
        grace_until: B_GRACE_UNTIL,
      });
    });

    test("a dunning still inside its grace admits the newly pinned period", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await applyOn(database, started());
      // B is dunned the day before C pays, so C lands inside the 48-hour grace.
      const DUNNED_LATE = "2027-02-06T00:00:00.000Z";
      const LATE_GRACE = "2027-02-08T00:00:00.000Z";
      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-past-due-late",
          sequence: 2,
          type: "subscription.past_due",
          occurredAt: DUNNED_LATE,
          effectiveAt: DUNNED_LATE,
          payload: { subscriptionRef: "sub-1" },
        }),
        { now: new Date(DUNNED_LATE) },
      );
      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-renewed-c",
          sequence: 3,
          type: "subscription.renewed",
          occurredAt: C_PAID_AT,
          effectiveAt: C_START,
          payload: { subscriptionRef: "sub-1", planId: "pro", periodStart: C_START, periodEnd: C_END },
        }),
        { now: new Date(C_PAID_AT) },
      );

      expect(facts.subscription()).toMatchObject({
        current_period_start: C_START,
        payment_status: "past_due",
        grace_until: LATE_GRACE,
      });
      const pins = {
        periodStart: C_START,
        subscriptionRef: "sub-1",
        catalogVersionId: liveCatalogId(database),
      };
      expect(await admissionAt(database, pins, C_PAID_AT)).toEqual({ read: null, sql: 1 });
      // Equality with the deadline denies on both paths.
      expect(await admissionAt(database, pins, LATE_GRACE)).toEqual({
        read: "not-entitled",
        sql: 0,
      });
    });

    test("a second payment while B stays dunned cannot move the deadline", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await dunnedThenCPaid(database);

      // A further correction from a later payment repeats the same instant.
      expect(facts.subscription()).toMatchObject({ grace_until: B_GRACE_UNTIL });
      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-correction-b-again",
          sequence: 5,
          type: "subscription.past_due",
          occurredAt: "2027-02-20T00:00:00.000Z",
          effectiveAt: B_DUNNED_AT,
          payload: { subscriptionRef: "sub-1" },
        }),
        { now: new Date("2027-02-20T00:00:00.000Z") },
      );
      expect(facts.subscription()).toMatchObject({ grace_until: B_GRACE_UNTIL });
    });

    test("B's last payment is a stale period, then recovery clears the dunning", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await dunnedThenCPaid(database);

      // B pays after C: its period event is older than the live period, so it
      // changes nothing — the gateway says so too.
      expect(
        await applyOn(
          database,
          gatewayEvent({
            sourceEventId: "evt-renewed-b-late",
            sequence: 5,
            type: "subscription.renewed",
            occurredAt: B_PAID_AT,
            effectiveAt: B_START,
            payload: { subscriptionRef: "sub-1", planId: "pro", periodStart: B_START, periodEnd: B_END },
          }),
          { now: new Date(B_PAID_AT) },
        ),
      ).toMatchObject({ kind: "ignored_stale" });
      expect(facts.subscription()).toMatchObject({
        current_period_start: C_START,
        payment_status: "past_due",
      });

      expect(
        await applyOn(
          database,
          gatewayEvent({
            sourceEventId: "evt-recovered-b",
            sequence: 6,
            type: "subscription.recovered",
            occurredAt: B_PAID_AT,
            effectiveAt: B_PAID_AT,
            payload: { subscriptionRef: "sub-1" },
          }),
          { now: new Date(B_PAID_AT) },
        ),
      ).toMatchObject({ kind: "applied" });
      expect(facts.subscription()).toMatchObject({ payment_status: "current", grace_until: null });
    });

    test("a later repaired notice about an older period wins by sequence", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await applyOn(database, started());

      // B is dunned at day 10.
      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-past-due-b-day10",
          sequence: 2,
          type: "subscription.past_due",
          occurredAt: "2027-01-10T00:00:00.000Z",
          effectiveAt: "2027-01-10T00:00:00.000Z",
          payload: { subscriptionRef: "sub-1" },
        }),
      );
      expect(facts.subscription()).toMatchObject({ grace_until: "2027-01-12T00:00:00.000Z" });

      // A repaired notice about the older period A lands at a LATER sequence but
      // carries day 5. The consumer applies in sequence order, so this is the
      // dunning it now holds.
      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-past-due-a-repaired",
          sequence: 3,
          type: "subscription.past_due",
          occurredAt: "2027-01-11T00:00:00.000Z",
          effectiveAt: "2027-01-05T00:00:00.000Z",
          payload: { subscriptionRef: "sub-1" },
        }),
        { now: new Date("2027-01-11T00:00:00.000Z") },
      );
      expect(facts.subscription()).toMatchObject({ grace_until: "2027-01-07T00:00:00.000Z" });

      // C pays, then the gateway's correction re-asserts the dunning. It must
      // repeat day 5 — the sequence-latest notice — and must not jump back to
      // B's day 10.
      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-renewed-c-2",
          sequence: 4,
          type: "subscription.renewed",
          occurredAt: "2027-02-07T00:00:00.000Z",
          effectiveAt: C_START,
          payload: { subscriptionRef: "sub-1", planId: "pro", periodStart: C_START, periodEnd: C_END },
        }),
        { now: new Date(C_PAID_AT) },
      );
      // The renewal carries the dunning in force: day 5's deadline.
      expect(facts.subscription()).toMatchObject({
        payment_status: "past_due",
        grace_until: "2027-01-07T00:00:00.000Z",
      });

      await applyOn(
        database,
        gatewayEvent({
          sourceEventId: "evt-correction-a-instant",
          sequence: 5,
          type: "subscription.past_due",
          occurredAt: "2027-02-07T00:00:00.000Z",
          effectiveAt: "2027-01-05T00:00:00.000Z",
          payload: { subscriptionRef: "sub-1" },
        }),
        { now: new Date(C_PAID_AT) },
      );
      expect(facts.subscription()).toMatchObject({
        payment_status: "past_due",
        grace_until: "2027-01-07T00:00:00.000Z",
      });
    });

    test("a dunning for another subscription reference is ignored", async () => {
      const database = withGrace(db());
      const facts = factsOf(database);
      await dunnedThenCPaid(database);

      expect(
        await applyOn(
          database,
          gatewayEvent({
            sourceEventId: "evt-past-due-other-ref",
            sequence: 5,
            type: "subscription.past_due",
            occurredAt: C_PAID_AT,
            effectiveAt: B_DUNNED_AT,
            payload: { subscriptionRef: "sub-replaced" },
          }),
          { now: new Date(C_PAID_AT) },
        ),
      ).toMatchObject({ kind: "ignored_stale" });
      expect(facts.subscription()).toMatchObject({
        payment_status: "past_due",
        grace_until: B_GRACE_UNTIL,
      });
    });
  });

  test("past_due without a stored setting pins the 72-hour default", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(database, lifecycle("subscription.past_due"));

    expect(facts.subscription()?.grace_until).toBe("2026-12-08T00:00:00.000Z");
  });

  test("expiry is terminal and expires the unused subscription lots", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    expect(await applyOn(database, lifecycle("subscription.expired"))).toEqual({
      kind: "applied",
      sequence: 2,
      type: "subscription.expired",
    });

    expect(facts.subscription()).toMatchObject({ status: "expired", cancel_at_period_end: 1 });
    expect(facts.lots()[0]?.remaining_micros).toBe(0);
    expect(facts.entries().filter((entry) => entry.kind === "expire")).toHaveLength(1);

    // A delivery for the position another gateway event already holds is a
    // recoverable conflict: a retired period is never silently revived, and the
    // sender must retry on its next position.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-renew-late",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    ).toEqual({ kind: "conflict" });
  });
});

describe("refunds select only subscription lots", () => {
  function pricePaidPeriod(database: TestD1): void {
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
  }

  function seedOtherSources(database: TestD1): void {
    for (const [id, source, amount, sequence] of [
      ["comp:manual", "comp", 50_000_000, 100],
      ["topup:manual", "top_up", 30_000_000, 101],
    ] as const) {
      database.raw
        .prepare(
          `INSERT INTO billing_credit_lots (
             id, workspace_id, source, granted_micros, remaining_micros, expires_at,
             sequence, catalog_version_id, source_ref, created_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)`,
        )
        .run(id, WORKSPACE, source, amount, amount, sequence, AT);
    }
  }

  test("a full refund revokes every unused subscription lot and leaves top-up and comp alone", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());
    seedOtherSources(database);

    expect(await applyOn(database, refund())).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });

    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect(facts.lots()).toEqual([
      { id: "comp:manual", source: "comp", remaining_micros: 50_000_000 },
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: "topup:manual", source: "top_up", remaining_micros: 30_000_000 },
    ]);
    expect(facts.entries().filter((entry) => entry.kind === "expire").map((entry) => entry.lot_id)).toEqual([
      `subscription:${WORKSPACE}:sub-1:${AT}`,
    ]);
  });

  test("a partial refund revokes by remaining-value proportionality", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());
    seedOtherSources(database);

    await applyOn(database, refund({ kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }));
    // 1 000 000 000 × 500 ÷ 2000 = 250 000 000 revoked.
    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(750_000_000);
    expect(facts.subscription()).toMatchObject({ status: "active", refunded_cents: 500 });

    await applyOn(
      database,
      refund({ sourceEventId: "ref-2", sequence: 4, kind: "partial", amountCents: 500, cumulativeAmountCents: 1000 }),
    );
    // Remaining value 1500 cents: 750 000 000 × 500 ÷ 1500 = 250 000 000.
    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(500_000_000);
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(facts.lots().filter((lot) => lot.source !== "subscription").map((lot) => lot.remaining_micros)).toEqual([
      50_000_000,
      30_000_000,
    ]);
  });

  test("a partial refund is rounded up to the next whole micro-Credit", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());

    await applyOn(database, refund({ kind: "partial", amountCents: 1, cumulativeAmountCents: 1 }));
    // 1 000 000 000 × 1 ÷ 2000 = 500 000 exactly; a 3-cent price would have
    // needed the ceiling. Use a 3-cent slice of the 2000-cent period instead.
    expect(facts.lots()[0]?.remaining_micros).toBe(INCLUDED_MICROS - 500_000);

    const other = db();
    other.raw.prepare("UPDATE plans SET monthly_price_cents = 3 WHERE id = 'pro'").run();
    await applyOn(other, started());
    await applyOn(other, refund({ kind: "partial", amountCents: 1, cumulativeAmountCents: 1 }));
    // 1 000 000 000 × 1 ÷ 3 = 333 333 333.33… → ceiling 333 333 334.
    const remaining = factsOf(other).lots().find((lot) => lot.source === "subscription")?.remaining_micros;
    expect(remaining).toBe(INCLUDED_MICROS - 333_333_334);
  });

  test("a previous period's refund arriving after the renewal changes nothing", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-renew",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );
    const before = { subscription: facts.subscription(), lots: facts.lots(), entries: facts.entries() };

    // Same subscription, but the period that has already been closed: the money
    // belonged to a period the tenant has moved past.
    expect(
      await applyOn(
        database,
        refund({ subscriptionRef: "sub-1", periodStart: AT, sourceEventId: "refund-old", sequence: 3 }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 3 });

    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.subscription()).toMatchObject({ current_period_start: PERIOD_END, refunded_cents: 0 });
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.entries()).toEqual(before.entries);

    // The live period's own refund still applies.
    expect(
      await applyOn(
        database,
        refund({ subscriptionRef: "sub-1", periodStart: PERIOD_END, sourceEventId: "refund-new", sequence: 4 }),
      ),
    ).toEqual({ kind: "applied", sequence: 4, type: "subscription.refunded" });
  });

  test("a partial refund with no pinned period price is refused and writes nothing", async () => {
    const database = db();
    const facts = factsOf(database);
    // Pro's seeded price is NULL: not configured, so the proportionality has no
    // denominator and the store refuses instead of inventing one.
    await applyOn(database, started());
    const before = { subscription: facts.subscription(), lots: facts.lots() };

    expect(await applyOn(database, refund({ kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }))).toEqual({
      kind: "refused",
      reason: "partial refund needs the pinned period price and the catalog has none",
    });
    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.inbox()).toHaveLength(1);
  });

  test("the exact out-of-order pair: cumulative 1000 first, then the stale cumulative 500", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());

    // 1 000 000 000 × 1000 ÷ 2000 = 500 000 000 revoked, matching the 1000 cents
    // this delivery says have been refunded in total.
    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "refund-late",
          sequence: 3,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 3, type: "subscription.refunded" });
    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(500_000_000);
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    const entriesAfterFirst = facts.entries();

    // The earlier refund now arrives out of order. Its cumulative is already
    // accounted for, so it must add no revocation and no ledger row.
    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "refund-early",
          sequence: 4,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 500,
        }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });

    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(500_000_000);
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(facts.entries()).toEqual(entriesAfterFirst);
  });

  test("an out-of-order lower cumulative refund revokes nothing and records itself stale", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());
    await applyOn(database, refund({ kind: "partial", amountCents: 1000, cumulativeAmountCents: 1000 }));
    const afterSecond = facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros;

    // The FIRST refund (cumulative 500) arrives after the second. Its delta is
    // negative, so it must not revoke twice — but it is a real delivery, so it
    // is recorded as stale rather than refused.
    expect(
      await applyOn(
        database,
        refund({ sourceEventId: "ref-1-late", sequence: 4, kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });

    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(afterSecond);
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(facts.inbox().map((row) => row.outcome)).toEqual(["applied", "applied", "ignored_stale"]);
  });

  test("each accepted refund revokes only its own cumulative delta", async () => {
    const database = db();
    const facts = factsOf(database);
    pricePaidPeriod(database);
    await applyOn(database, started());

    // 1000 of 2000 refunded: 1 000 000 000 × 1000 ÷ 2000 = 500 000 000.
    await applyOn(database, refund({ kind: "partial", amountCents: 1000, cumulativeAmountCents: 1000 }));
    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(500_000_000);

    // A LATER cumulative adds only its own 500 of value: remaining value is
    // 1000, so 500 000 000 × 500 ÷ 1000 = 250 000 000 more.
    await applyOn(
      database,
      refund({ sourceEventId: "ref-later", sequence: 4, kind: "partial", amountCents: 500, cumulativeAmountCents: 1500 }),
    );
    expect(facts.lots().find((lot) => lot.source === "subscription")?.remaining_micros).toBe(250_000_000);
    expect(facts.subscription()?.refunded_cents).toBe(1500);
  });

});

describe("only an accepted period transition mints or expires Credits", () => {
  test("an older-period event at a higher sequence leaves the subscription and the live balance alone", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-renew",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );
    const before = {
      subscription: facts.subscription(),
      lots: facts.lots(),
      entries: facts.entries(),
      balance: await liveBalance(database),
    };

    // A LATER sequence number describing the FIRST period: ordering alone is
    // not permission to rewind a period the tenant has moved past.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-old-period",
          sequence: 9,
          type: "subscription.started",
          periodStart: AT,
          periodEnd: PERIOD_END,
        }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 9 });

    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.entries()).toEqual(before.entries);
    expect(await liveBalance(database)).toEqual(before.balance);
  });

  test("an early future renewal is deferred and leaves the current allowance spendable", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const before = {
      subscription: facts.subscription(),
      lots: facts.lots(),
      entries: facts.entries(),
      balance: await liveBalance(database),
    };
    expect(before.balance.includedRemainingMicros).toBe(INCLUDED_MICROS);

    // The next period has not started yet: applying it now would revoke the
    // allowance the tenant is still using for the current one.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-early",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 2, dueAt: PERIOD_END });

    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.entries()).toEqual(before.entries);
    // The current lot is still whole and still expires at its own period end.
    expect(await liveBalance(database)).toEqual(before.balance);
    expect(facts.lots()[0]?.remaining_micros).toBe(INCLUDED_MICROS);
  });

  test("a normal renewal expires only the prior lots that already ended", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    // A lot from a period that closed early, plus one that is already expired:
    // both are closed, the live lot is not.
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('subscription:sub-1:old', ?, 'subscription', 200000000, 200000000, ?, 90, NULL, 'sub-1', ?)`,
      )
      .run(WORKSPACE, PERIOD_END, AT);

    await applyOn(
      database,
      started({
        sourceEventId: "evt-renew",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );

    // The prior lot ended exactly at the new period start, so it is closed; the
    // new period's lot is live.
    expect(facts.lots()).toEqual([
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`, source: "subscription", remaining_micros: INCLUDED_MICROS },
      { id: "subscription:sub-1:old", source: "subscription", remaining_micros: 0 },
    ]);
    const closed = await liveBalance(database);
    // Only the new period's allowance is spendable.
    expect(closed.balanceMicros).toBe(INCLUDED_MICROS);
    expect(closed.includedRemainingMicros).toBe(INCLUDED_MICROS);
  });

  test("a renewal whose prior period has not ended yet keeps that allowance live", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    // A lot still inside its own period at the renewal instant.
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('subscription:sub-1:live', ?, 'subscription', 100000000, 100000000, ?, 90, NULL, 'sub-1', ?)`,
      )
      .run(WORKSPACE, NEXT_END, AT);
    // A raw seed writes no projection; rebuild once so `before` is the real
    // balance the tenant sees rather than the stale pre-seed row.
    await rebuildWorkspaceBillingProjection(database, WORKSPACE, NOW);
    const before = await liveBalance(database);
    expect(before.balanceMicros).toBe(INCLUDED_MICROS + 100_000_000);

    await applyOn(
      database,
      started({
        sourceEventId: "evt-renew",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );

    // Not closed yet, so it is NOT revoked early; the new grant joins it while
    // the period that did end is closed.
    expect(facts.lots().find((lot) => lot.id === "subscription:sub-1:live")?.remaining_micros).toBe(100_000_000);
    const after = await liveBalance(database);
    // The 100 000 000 lot survived; the expired period's 1 000 000 000 closed
    // and the new period's 1 000 000 000 replaced it, so the live balance is
    // unchanged in total and still includes the surviving lot.
    expect(after.balanceMicros).toBe(INCLUDED_MICROS + 100_000_000);
    expect(after.includedRemainingMicros).toBe(INCLUDED_MICROS + 100_000_000);
  });
});

describe("a future renewal is deferred, not dropped", () => {
  test("early delivery, unchanged balance, one application when due, then nothing", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const before = {
      subscription: facts.subscription(),
      lots: facts.lots(),
      entries: facts.entries(),
      balance: await liveBalance(database),
    };

    const early = started({
      sourceEventId: "evt-early",
      type: "subscription.renewed",
      sequence: 2,
      periodStart: PERIOD_END,
      periodEnd: NEXT_END,
    });
    expect(await applyOn(database, early)).toEqual({ kind: "deferred", sequence: 2, dueAt: PERIOD_END });

    // The delivery is durable evidence, not a loss.
    expect(facts.inbox()).toEqual([
      { source_event_id: "evt-1", sequence: 1, outcome: "applied" },
      { source_event_id: "evt-early", sequence: 2, outcome: "deferred" },
    ]);
    expect(
      database.raw
        .query<{ due_at: string; applied_at: string | null }, []>(
          "SELECT due_at, applied_at FROM billing_deferred_events",
        )
        .all(),
    ).toEqual([{ due_at: PERIOD_END, applied_at: null }]);

    // A repeated early delivery is still the same no-op it was.
    expect(await applyOn(database, early)).toEqual({ kind: "duplicate", sequence: 2 });
    expect(await liveBalance(database)).toEqual(before.balance);

    // Before its due instant the scan does nothing.
    expect(await applyDueBillingEvents(database, NOW)).toEqual({
      examined: 0,
      applied: 0,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toEqual(before.subscription);
    expect(await liveBalance(database)).toEqual(before.balance);

    // At its due instant it applies ONCE, producing the normal renewal effects.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-1",
      current_period_start: PERIOD_END,
      current_period_end: NEXT_END,
    });
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );
    const afterApply = await liveBalance(database);
    expect(afterApply.balanceMicros).toBe(INCLUDED_MICROS);
    expect(
      facts.inbox().filter((row) => row.source_event_id === "evt-early" && row.outcome === "applied"),
    ).toEqual([]);
    expect(
      database.raw
        .query<{ applied_at: string | null }, []>("SELECT applied_at FROM billing_deferred_events")
        .all(),
    ).toEqual([{ applied_at: PERIOD_END }]);

    // A second scan finds nothing due and changes nothing.
    expect(await applyDueBillingEvents(database, new Date(NEXT_END))).toEqual({
      examined: 0,
      applied: 0,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(await liveBalance(database)).toEqual(afterApply);
    expect(facts.lots()).toEqual(
      facts.lots().map((lot) =>
        lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}` ? { ...lot, remaining_micros: INCLUDED_MICROS } : lot,
      ),
    );
  });

  test("a past_due recorded BEFORE the deferral is still carried into the new period", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    // The tenant goes past due first, then a renewal is announced early.
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 2 }));
    const grace = facts.subscription()?.grace_until;
    expect(facts.subscription()).toMatchObject({ payment_status: "past_due", grace_until: grace });

    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-early",
          type: "subscription.renewed",
          sequence: 3,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 3, dueAt: PERIOD_END });

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });

    // The payment problem was never resolved, so the new period starts past due
    // with the SAME pinned grace deadline.
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "past_due",
      grace_until: grace,
    });
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );
  });

  test("a past_due recovered before the deferral starts the new period current", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 2 }));
    await applyOn(database, lifecycle("subscription.recovered", { sourceEventId: "evt-rec", sequence: 3 }));
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 4,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    await applyDueBillingEvents(database, new Date(PERIOD_END));
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "current",
      grace_until: null,
    });
  });

  test("an unrecovered past_due survives the deferred renewal", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 }));
    const grace = facts.subscription()?.grace_until;
    expect(facts.subscription()).toMatchObject({ payment_status: "past_due", grace_until: grace });

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });

    // A period boundary does not settle a payment problem.
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "past_due",
      grace_until: grace,
    });
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );
  });

  test("a deferred activation at an already-expired grace keeps admission refused", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('billing.past_due_grace_hours', '48', ?)",
      )
      .run(AT);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // Dunned well before the boundary: 2026-12-05 + 48h = 2026-12-07.
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 }));
    const grace = facts.subscription()?.grace_until;
    expect(grace).toBe("2026-12-07T00:00:00.000Z");

    // The activation happens after that grace expired, and preserves it.
    const activation = "2027-01-05T00:00:00.000Z";
    expect(await applyDueBillingEvents(database, new Date(activation))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "past_due",
      grace_until: grace,
    });
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );

    // The activation's own lot does not admit a reservation past the deadline.
    const pins = {
      periodStart: PERIOD_END,
      subscriptionRef: "sub-1",
      catalogVersionId: liveCatalogId(database),
    };
    expect(await admissionAt(database, pins, activation)).toEqual({ read: "not-entitled", sql: 0 });
  });

  test("a deferred activation inside the preserved grace still admits the new period", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw
      .prepare(
        "INSERT INTO review_runtime_settings (key, value, updated_at) VALUES ('billing.past_due_grace_hours', '48', ?)",
      )
      .run(AT);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // Dunned one day before the boundary: 2027-01-04 + 48h = 2027-01-06, so the
    // activation at the boundary still lands inside the advertised grace.
    const DUNNED = "2027-01-04T00:00:00.000Z";
    const GRACE = "2027-01-06T00:00:00.000Z";
    await applyOn(
      database,
      lifecycle("subscription.past_due", {
        sourceEventId: "evt-pd",
        sequence: 3,
        effectiveAt: DUNNED,
      }),
      { now: new Date(DUNNED) },
    );
    expect(facts.subscription()).toMatchObject({ payment_status: "past_due", grace_until: GRACE });

    const activation = PERIOD_END;
    expect(await applyDueBillingEvents(database, new Date(activation))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });

    // The boundary carried the dunning forward with its exact deadline; no
    // follow-up delivery was applied.
    expect(facts.subscription()).toMatchObject({
      current_period_start: activation,
      payment_status: "past_due",
      grace_until: GRACE,
    });
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${activation}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );

    // The newly pinned period is admitted while the preserved grace holds, and
    // refused once the deadline is reached.
    const pins = {
      periodStart: activation,
      subscriptionRef: "sub-1",
      catalogVersionId: liveCatalogId(database),
    };
    expect(await admissionAt(database, pins, activation)).toEqual({ read: null, sql: 1 });
    expect(await admissionAt(database, pins, "2027-01-05T23:59:59.999Z")).toEqual({ read: null, sql: 1 });
    expect(await admissionAt(database, pins, GRACE)).toEqual({ read: "not-entitled", sql: 0 });
  });

  test("a recovered past_due lets the deferred renewal start current", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 }));
    await applyOn(database, lifecycle("subscription.recovered", { sourceEventId: "evt-rec", sequence: 4 }));

    await applyDueBillingEvents(database, new Date(PERIOD_END));
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "current",
      grace_until: null,
    });
  });

  test("the deferred renewal is applied once even if the scan runs twice at the same instant", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    await applyDueBillingEvents(database, new Date(PERIOD_END));
    const afterFirst = await liveBalance(database);
    const lotsAfterFirst = facts.lots();
    expect(afterFirst.balanceMicros).toBe(INCLUDED_MICROS);

    // The row is applied, so the second scan examines nothing — the grant is
    // deterministic by lot id, so even a re-run could not mint a second one.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 0,
      applied: 0,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.lots()).toEqual(lotsAfterFirst);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(2);
  });
});

describe("a deferral superseded by a later decision never activates", () => {
  test("a cancellation after the early renewal supersedes it at the due scan", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // A later decision: the tenant cancels while still in the paid period.
    expect(await applyOn(database, lifecycle("subscription.canceled", { sequence: 3 }))).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.canceled",
    });
    const beforeScan = { subscription: facts.subscription(), lots: facts.lots(), balance: await liveBalance(database) };
    expect(beforeScan.subscription).toMatchObject({ current_period_start: AT, cancel_at_period_end: 1 });

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });

    // The future period is NOT activated and the cancellation is NOT reset.
    expect(facts.subscription()).toEqual(beforeScan.subscription);
    expect(facts.lots()).toEqual(beforeScan.lots);
    expect(await liveBalance(database)).toEqual(beforeScan.balance);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(1);

    const row = database.raw
      .query<{ applied_at: string | null; superseded_at: string | null }, []>(
        "SELECT applied_at, superseded_at FROM billing_deferred_events",
      )
      .get();
    expect(row).toEqual({ applied_at: null, superseded_at: PERIOD_END });

    // A later scan finds nothing left to examine.
    expect(await applyDueBillingEvents(database, new Date(NEXT_END))).toEqual({
      examined: 0,
      applied: 0,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toEqual(beforeScan.subscription);
  });

  test("retirement between the deferral and its due scan invalidates it", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    // Retirement resolves the deferral in its own deletion batch.
    const retirement = await workspaceRetirementBillingStatements(database, WORKSPACE, AT);
    await database.batch(retirement);
    expect(
      database.raw
        .query<{ superseded_at: string | null }, []>(
          "SELECT superseded_at FROM billing_deferred_events",
        )
        .get(),
    ).toEqual({ superseded_at: AT });

    // The tenant is gone, so the due scan resurrects nothing.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 0,
      applied: 0,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({ status: "expired" });
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(1);
    expect(facts.lots()[0]?.remaining_micros).toBe(0);
  });
});

describe("the supersession predicate is scoped to real entitlement changes", () => {
  test("a comp grant after the early renewal does not cancel it", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    const granted = await applyOperatorCreditGrant(database, {
      workspaceId: WORKSPACE,
      amountMicros: 5_000_000,
      expiresAt: null,
      reason: "courtesy",
      actorLogin: "Support-Bot",
      now: AT,
    });
    expect(granted.status).toBe("applied");
    const grantId = granted.status === "applied" ? granted.grantId : "";

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });

    // The comp lot AND the new period's grant both exist.
    expect(facts.lots()).toEqual([
      { id: `comp:${grantId}`, source: "comp", remaining_micros: 5_000_000 },
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`, source: "subscription", remaining_micros: INCLUDED_MICROS },
    ]);
    const balance = await liveBalance(database);
    expect(balance.balanceMicros).toBe(INCLUDED_MICROS + 5_000_000);
  });

  test("a later payment-state event does not cancel the paid renewal either", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 }));
    await applyOn(database, lifecycle("subscription.recovered", { sourceEventId: "evt-rec", sequence: 4 }));

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()?.current_period_start).toBe(PERIOD_END);
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );
  });

  test("an override admitted before the deferral does not cancel the later renewal", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    // The operator decides the plan first, on a LATER clock than the purchase
    // that follows it — the receipt instant is not the order.
    expect(
      await applyOperatorPlanOverride(database, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: new Date(Date.parse(AT) + 3_600_000).toISOString(),
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    // ...and the tenant buys a future period afterwards, with the earlier clock.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-early",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
        { now: new Date(AT) },
      ),
    ).toEqual({ kind: "deferred", sequence: 2, dueAt: PERIOD_END });

    // Commit order decides: the override was admitted first even though its
    // receipt carries the later clock, so it did not displace the purchase.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-1",
      current_period_start: PERIOD_END,
    });
    expect(
      facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`),
    ).toBe(true);
  });

  test("an override admitted after the deferral supersedes it in the same millisecond", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    expect(
      await applyOperatorPlanOverride(database, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    // The two receipts share `received_at`; the commit order still separates
    // them, so the later decision supersedes.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    // The operator decision stands and the period never activates.
    expect(facts.subscription()).toMatchObject({ plan_id: "pro" });
    expect(
      facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`),
    ).toBe(false);
  });

  test("an override at operator sequence 2 supersedes a gateway deferral at sequence 1", async () => {
    const database = db();
    const facts = factsOf(database);
    // A near-future first period is deferred at gateway sequence 1 (its terms
    // are still priceable); the operator then writes sequence 1 (grant) and 2
    // (override).
    const soonStart = new Date(NOW.getTime() + 60_000).toISOString();
    const soonEnd = new Date(Date.parse(soonStart) + 30 * 86_400_000).toISOString();
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-deferred",
          sequence: 1,
          periodStart: soonStart,
          periodEnd: soonEnd,
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 1, dueAt: soonStart });
    expect(
      (
        await applyOperatorCreditGrant(database, {
          workspaceId: WORKSPACE,
          amountMicros: 1_000,
          expiresAt: null,
          reason: "before the override",
          actorLogin: "Support-Bot",
          now: AT,
        })
      ).status,
    ).toBe("applied");
    expect(
      await applyOperatorPlanOverride(database, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    expect(await applyDueBillingEvents(database, new Date(soonStart))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    // The override committed after the deferral, so it displaced it.
    expect(facts.subscription()).toMatchObject({ plan_id: "pro" });
    expect(
      facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${soonStart}`),
    ).toBe(false);
  });

  test("an override that prepared first but committed after the deferral supersedes it", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    // The override's plan/workspace reads and statement build happen first;
    // the deferral then commits before the override's own batch.
    const racing = raceBeforeBatch(database, () =>
      applyOn(
        database,
        started({
          sourceEventId: "evt-early",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    );
    expect(
      await applyOperatorPlanOverride(racing, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    // Commit order — not the instant either side prepared — decides.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({ plan_id: "pro" });
    expect(
      facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`),
    ).toBe(false);
  });

  test("a concurrent override makes the activation batch inert", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    // The override commits after the scan's relevance read but before its
    // activation batch, which must then abort on the write-time fence.
    const racing = raceBeforeBatch(database, () =>
      applyOperatorPlanOverride(database, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: new Date(Date.parse(AT) + 3_600_000).toISOString(),
      }),
    );
    expect(await applyDueBillingEvents(racing, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({ plan_id: "pro" });
    expect(
      facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`),
    ).toBe(false);
  });

  test("a partial refund of the prior period does not cancel the deferred renewal", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // A partial refund of the CURRENT period: the subscription stays in force,
    // so the future period must still be granted.
    expect(
      await applyOn(database, refund({ kind: "partial", amountCents: 500, cumulativeAmountCents: 500, sequence: 3 })),
    ).toEqual({ kind: "applied", sequence: 3, type: "subscription.refunded" });

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );
    expect(facts.subscription()?.current_period_start).toBe(PERIOD_END);
    // The prior period's lot ends at the new start, so it closes with it; the
    // new period's grant is what remains spendable.
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${AT}`)?.remaining_micros).toBe(0);
    const balance = await liveBalance(database);
    expect(balance.includedRemainingMicros).toBe(INCLUDED_MICROS);
  });

  test("a full refund of the prior period still supersedes the deferred renewal", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    await applyOn(database, refund({ sequence: 3 }));

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
  });

  test("a later replacement subscription supersedes the deferral", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // A different subscription takes over at the same instant.
    expect(
      await applyOn(
        database,
        started({ sourceEventId: "evt-swap", sequence: 3, type: "subscription.started", subscriptionRef: "sub-2" }),
      ),
    ).toEqual({ kind: "applied", sequence: 3, type: "subscription.started" });
    const subscriptionBefore = facts.subscription();

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });

    // The replaced subscription's future period never activates.
    expect(facts.subscription()).toEqual(subscriptionBefore);
    expect(facts.subscription()?.subscription_ref).toBe("sub-2");
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
  });

  test("a later period of the SAME subscription supersedes the earlier deferral", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // The tenant was renewed further ahead by a later accepted sale.
    await applyOn(
      database,
      started({
        sourceEventId: "evt-further",
        sequence: 3,
        type: "subscription.renewed",
        periodStart: NEXT_END,
        periodEnd: "2027-03-05T00:00:00.000Z",
      }),
      { now: new Date(NEXT_END) },
    );

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(facts.subscription()?.current_period_start).toBe(NEXT_END);
  });

  test("a cancellation recorded for another subscription does not supersede this deferral", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // An applied cancellation that names a subscription this tenant never had
    // (a mis-routed delivery that still landed in the inbox): it is evidence of
    // something else, so it must not decide this deferral's fate.
    await database.batch([
      database
        .prepare(
          `INSERT INTO billing_events (
             source, source_event_id, workspace_id, sequence, type, occurred_at,
             effective_at, payload, payload_hash, outcome, received_at
           ) VALUES ('gateway', 'evt-foreign-cancel', ?1, 3, 'subscription.canceled', ?2, ?2, ?3, 'h', 'applied', ?2)`,
        )
        .bind(WORKSPACE, AT, JSON.stringify({ subscriptionRef: "sub-foreign" })),
    ]);

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()?.current_period_start).toBe(PERIOD_END);
  });

  test("a deleted workspace supersedes its deferral even without retirement having run", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    // The soft delete happened outside the billing path: no retirement event,
    // no deferral invalidation, only the stamp.
    database.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = ?").run(AT, WORKSPACE);
    expect(
      database.raw
        .query<{ superseded_at: string | null }, []>("SELECT superseded_at FROM billing_deferred_events")
        .get(),
    ).toEqual({ superseded_at: null });

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });

    // Nothing was activated for the retired tenant.
    expect(facts.subscription()?.current_period_start).toBe(AT);
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
  });
});

describe("lifecycle events only touch the subscription they name", () => {
  /** One workspace whose provider subscription has been replaced by a second. */
  async function replaced(): Promise<{ database: TestD1; facts: ReturnType<typeof factsOf> }> {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-b",
        sequence: 2,
        type: "subscription.renewed",
        subscriptionRef: "sub-b",
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );
    return { database, facts };
  }

  test("a replaced subscription's lifetime events cannot touch its successor or its lots", async () => {
    const { database, facts } = await replaced();
    const before = { subscription: facts.subscription(), lots: facts.lots() };
    expect(before.subscription?.subscription_ref).toBe("sub-b");

    for (const [index, type] of [
      "subscription.canceled",
      "subscription.past_due",
      "subscription.recovered",
      "subscription.expired",
    ].entries()) {
      const outcome = await applyOn(database, {
        version: BILLING_EVENT_VERSION,
        source: "gateway",
        sourceEventId: `evt-a-${type}`,
        workspaceId: WORKSPACE,
        sequence: 3 + index,
        type,
        occurredAt: AT,
        effectiveAt: AT,
        payload: { subscriptionRef: "sub-a" },
      });
      expect(outcome, type).toEqual({ kind: "ignored_stale", sequence: 3 + index });
    }

    // The successor keeps its period, its status and its allowance.
    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-b:${PERIOD_END}`)?.remaining_micros).toBe(
      INCLUDED_MICROS,
    );
    expect(facts.inbox().filter((row) => row.outcome === "ignored_stale")).toHaveLength(4);
  });

  test("a replaced subscription's refund cannot touch its successor", async () => {
    const { database, facts } = await replaced();
    const before = { subscription: facts.subscription(), lots: facts.lots() };

    expect(
      await applyOn(database, refund({ subscriptionRef: "sub-a", sourceEventId: "refund-a", sequence: 4 })),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });

    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(facts.subscription()?.refunded_cents).toBe(0);

    // The successor's own refund still applies.
    expect(
      await applyOn(
        database,
        refund({
          subscriptionRef: "sub-b",
          periodStart: PERIOD_END,
          sourceEventId: "refund-b",
          sequence: 5,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 5, type: "subscription.refunded" });
    expect(facts.subscription()).toMatchObject({ subscription_ref: "sub-b", status: "refunded" });
  });

  test("the replacement's own lifecycle events still apply", async () => {
    const { database, facts } = await replaced();

    expect(
      await applyOn(database, {
        version: BILLING_EVENT_VERSION,
        source: "gateway",
        sourceEventId: "evt-b-cancel",
        workspaceId: WORKSPACE,
        sequence: 5,
        type: "subscription.canceled",
        occurredAt: AT,
        effectiveAt: AT,
        payload: { subscriptionRef: "sub-b" },
      }),
    ).toEqual({ kind: "applied", sequence: 5, type: "subscription.canceled" });
    expect(facts.subscription()).toMatchObject({ subscription_ref: "sub-b", cancel_at_period_end: 1 });
  });
});

describe("same-period events preserve the period's provider state", () => {
  /** A paid period with 2000 cents of remaining value. */
  async function paidPeriod(): Promise<{ database: TestD1; facts: ReturnType<typeof factsOf> }> {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    return { database, facts };
  }

  test("a re-announced period keeps the refund it already has", async () => {
    const { database, facts } = await paidPeriod();
    await applyOn(database, refund({ kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }));
    const refundedLot = facts.lots()[0]?.remaining_micros;

    // A different source sequence describing the SAME period is a renewal
    // replay, not a new period: it must not hand the refund back.
    expect(
      await applyOn(
        database,
        started({ sourceEventId: "evt-repeat", sequence: 5, type: "subscription.renewed" }),
      ),
    ).toEqual({ kind: "applied", sequence: 5, type: "subscription.renewed" });

    expect(facts.subscription()?.refunded_cents).toBe(500);
    expect(facts.lots()[0]?.remaining_micros).toBe(refundedLot);
  });

  test("a re-announced period keeps its cancellation and its past-due grace", async () => {
    const { database, facts } = await paidPeriod();
    await applyOn(database, lifecycle("subscription.canceled"));
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 }));
    const grace = facts.subscription()?.grace_until;
    expect(facts.subscription()).toMatchObject({ cancel_at_period_end: 1, payment_status: "past_due" });
    expect(grace).toBe("2026-12-08T00:00:00.000Z");

    await applyOn(database, started({ sourceEventId: "evt-repeat", sequence: 4, type: "subscription.renewed" }));

    expect(facts.subscription()).toMatchObject({
      cancel_at_period_end: 1,
      payment_status: "past_due",
      grace_until: grace,
    });
  });

  test("a full refund is not undone by a re-announced same period", async () => {
    const { database, facts } = await paidPeriod();
    await applyOn(database, refund());
    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });

    expect(
      await applyOn(database, started({ sourceEventId: "evt-repeat", sequence: 5, type: "subscription.renewed" })),
    ).toEqual({ kind: "applied", sequence: 5, type: "subscription.renewed" });

    // Terminal stays terminal: a same-period replay is not a new sale.
    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect(facts.lots()[0]?.remaining_micros).toBe(0);
  });

  test("the same period start with a different reference is a replacement, not a replay", async () => {
    const { database, facts } = await paidPeriod();
    // Make the live period's allowance partly spent, so the replacement's own
    // grant is distinguishable from the old remainder.
    database.raw
      .prepare("UPDATE billing_credit_lots SET remaining_micros = 400000000 WHERE source = 'subscription'")
      .run();
    await applyOn(database, refund({ kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }));
    await applyOn(database, lifecycle("subscription.canceled", { sourceEventId: "evt-cancel", sequence: 3 }));

    expect(
      await applyOn(
        database,
        started({ sourceEventId: "evt-swap", sequence: 4, type: "subscription.started", subscriptionRef: "sub-2" }),
      ),
    ).toEqual({ kind: "applied", sequence: 4, type: "subscription.started" });

    // Identity and snapshot move to the new subscription, and the provider
    // state of the replaced one is gone — it was never this sale's state.
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-2",
      current_period_start: AT,
      cancel_at_period_end: 0,
      payment_status: "current",
      grace_until: null,
      refunded_cents: 0,
      status: "active",
    });
    // The replaced subscription's lot expires; the new one starts whole.
    expect(facts.lots()).toEqual([
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: `subscription:${WORKSPACE}:sub-2:${AT}`, source: "subscription", remaining_micros: INCLUDED_MICROS },
    ]);
    expect(
      facts.entries().filter((entry) => entry.kind === "expire").map((entry) => entry.lot_id),
    ).toEqual([`subscription:${WORKSPACE}:sub-1:${AT}`]);
  });

  test("a same-reference re-announcement of that period is still idempotent", async () => {
    const { database, facts } = await paidPeriod();
    await applyOn(database, refund());
    expect(facts.subscription()?.status).toBe("refunded");

    expect(
      await applyOn(database, started({ sourceEventId: "evt-repeat", sequence: 5, type: "subscription.renewed" })),
    ).toEqual({ kind: "applied", sequence: 5, type: "subscription.renewed" });
    expect(facts.subscription()).toMatchObject({ subscription_ref: "sub-1", status: "refunded" });
  });

  test("a genuinely later period does start current", async () => {
    const { database, facts } = await paidPeriod();
    await applyOn(database, refund({ kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }));
    await applyOn(database, lifecycle("subscription.canceled", { sourceEventId: "evt-cancel", sequence: 3 }));

    await applyOn(
      database,
      started({
        sourceEventId: "evt-next",
        sequence: 4,
        type: "subscription.renewed",
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );

    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      cancel_at_period_end: 0,
      payment_status: "current",
      grace_until: null,
      refunded_cents: 0,
    });
  });
});

describe("an operator override opens a fresh operator period", () => {
  test("a refunded workspace is no longer reporting a provider refund", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    await applyOn(database, refund());
    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });

    await applyOperatorPlanOverride(database, {
      workspaceId: WORKSPACE,
      planId: "free",
      actorLogin: "Support-Bot",
      now: AT,
    });

    expect(facts.subscription()).toEqual({
      plan_id: "free",
      status: "active",
      subscription_ref: null,
      current_period_start: null,
      current_period_end: null,
      cancel_at_period_end: 0,
      payment_status: "current",
      grace_until: null,
      refunded_cents: 0,
    });
  });

  test("a past-due workspace loses its grace and its unused subscription lots only", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('comp:keep', ?, 'comp', 5000000, 4000000, NULL, 50, NULL, 'support', ?)`,
      )
      .run(WORKSPACE, AT);
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('topup:keep', ?, 'top_up', 3000000, 3000000, NULL, 51, NULL, NULL, ?)`,
      )
      .run(WORKSPACE, AT);
    await applyOn(database, started());
    await applyOn(database, lifecycle("subscription.past_due"));
    const entriesBefore = facts.entries();

    await applyOperatorPlanOverride(database, {
      workspaceId: WORKSPACE,
      planId: "unlimited",
      actorLogin: "Support-Bot",
      now: AT,
    });

    expect(facts.subscription()).toMatchObject({
      plan_id: "unlimited",
      payment_status: "current",
      grace_until: null,
      cancel_at_period_end: 0,
      subscription_ref: null,
    });
    // The replaced provider period's allowance is closed with it; top-up and
    // comp lots stay spendable, and every ledger row is still there.
    expect(facts.lots()).toEqual([
      { id: "comp:keep", source: "comp", remaining_micros: 4_000_000 },
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: "topup:keep", source: "top_up", remaining_micros: 3_000_000 },
    ]);
    // The grant entry is still there and only one expiry was appended: the
    // ledger history is preserved, not rewritten.
    expect(entriesBefore.filter((entry) => entry.kind === "grant")).toEqual(
      facts.entries().filter((entry) => entry.kind === "grant"),
    );
    expect(facts.entries().filter((entry) => entry.kind === "expire")).toEqual([
      {
        id: `expire:subscription:${WORKSPACE}:sub-1:${AT}`,
        lot_id: `subscription:${WORKSPACE}:sub-1:${AT}`,
        kind: "expire",
        amount_micros: -INCLUDED_MICROS,
      },
    ]);
  });
});

describe("the projection refresh rides inside the event batch", () => {
  test("an applied event stores the projection in the same transaction", async () => {
    const database = db();
    await applyOn(database, started());

    const stored = database.raw
      .query<{ plan_id: string; subscription_status: string; included_remaining_micros: number }, []>(
        "SELECT plan_id, subscription_status, included_remaining_micros FROM workspace_billing_projection WHERE workspace_id = 'default'",
      )
      .get();
    expect(stored).toEqual({
      plan_id: "pro",
      subscription_status: "active",
      included_remaining_micros: INCLUDED_MICROS,
    });
  });

  test("a projection the schema refuses rolls the whole event back", async () => {
    const database = db();
    const facts = factsOf(database);
    // A stored subscription state this read model cannot render: the projection
    // CHECK aborts. A comp grant does not touch the subscription row, so the
    // refusal reaches the caller from inside the batch — and the lot that came
    // before the refresh must roll back with it.
    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at)
         VALUES (?, 'pro', 'paused', ?, ?)`,
      )
      .run(WORKSPACE, AT, AT);

    await expect(
      applyOperatorCreditGrant(database, {
        workspaceId: WORKSPACE,
        amountMicros: 1_000_000,
        expiresAt: null,
        reason: "would be refused",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).rejects.toThrow(/CHECK constraint failed/);

    expect(facts.count("SELECT COUNT(*) AS n FROM billing_events")).toBe(0);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_lots")).toBe(0);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(0);
    expect(facts.count("SELECT COUNT(*) AS n FROM workspace_billing_projection")).toBe(0);
    expect(facts.subscription()?.status).toBe("paused");
  });

  test("a duplicate replay repairs a stale projection without repeating a grant", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const lotsAfterFirst = facts.lots();
    const entriesAfterFirst = facts.entries();

    // Someone deleted the read model, or it never got written by an older
    // release: the replay must repair it.
    database.raw.prepare("DELETE FROM workspace_billing_projection").run();

    expect(await applyOn(database, started())).toEqual({ kind: "duplicate", sequence: 1 });

    expect(facts.lots()).toEqual(lotsAfterFirst);
    expect(facts.entries()).toEqual(entriesAfterFirst);
    expect(facts.count("SELECT COUNT(*) AS n FROM workspace_billing_projection")).toBe(1);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_events")).toBe(1);
  });
});

describe("operator writers are explicit and audited", () => {
  test("the comp grant mints one comp lot, never a top-up, with its audit row", async () => {
    const database = db();
    const facts = factsOf(database);

    const outcome = await applyOperatorCreditGrant(database, {
      workspaceId: WORKSPACE,
      amountMicros: 25_000_000,
      expiresAt: "2027-01-05T00:00:00.000Z",
      reason: "support courtesy",
      actorLogin: "Support-Bot",
      now: AT,
    });
    expect(outcome.status).toBe("applied");
    const grantId = outcome.status === "applied" ? outcome.grantId : "";

    expect(facts.lots()).toEqual([{ id: `comp:${grantId}`, source: "comp", remaining_micros: 25_000_000 }]);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_lots WHERE source = 'top_up'")).toBe(0);
    expect(facts.audit()).toEqual([
      {
        action: "workspace.credit.grant",
        detail_json: JSON.stringify({
          grantId,
          amountMicros: 25_000_000,
          expiresAt: "2027-01-05T00:00:00.000Z",
          reason: "support courtesy",
        }),
      },
    ]);
  });

  test("a comp grant that would overflow the workspace aggregate is refused", async () => {
    const database = db();
    const facts = factsOf(database);
    // An existing lot near the representable limit plus one valid grant is
    // enough for an aggregate no public reader can carry exactly.
    const nearLimit = Number.MAX_SAFE_INTEGER - 100;
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('lot-near-limit', 'default', 'comp', ?, ?, NULL, 1, NULL, NULL, ?)`,
      )
      .run(nearLimit, nearLimit, AT);

    const outcome = await applyOperatorCreditGrant(database, {
      workspaceId: WORKSPACE,
      amountMicros: 200,
      expiresAt: null,
      reason: "would overflow",
      actorLogin: "Support-Bot",
      now: AT,
    });

    expect(outcome).toEqual({
      status: "refused",
      reason: "the grant would push the workspace Credit balance outside the safe-integer domain",
    });
    // The whole event batch rolled back: no lot, inbox or audit row.
    expect(facts.lots()).toEqual([{ id: "lot-near-limit", source: "comp", remaining_micros: nearLimit }]);
    expect(facts.inbox()).toEqual([]);
    expect(facts.audit()).toEqual([]);
  });

  test("a business refusal after a prior local event is surfaced, not retried as a lost race", async () => {
    const database = db();
    expect(
      (
        await applyOperatorCreditGrant(database, {
          workspaceId: WORKSPACE,
          amountMicros: 1_000,
          expiresAt: null,
          reason: "prior grant",
          actorLogin: "Support-Bot",
          now: AT,
        })
      ).status,
    ).toBe("applied");

    const nearLimit = Number.MAX_SAFE_INTEGER - 100;
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('lot-near-limit', 'default', 'comp', ?, ?, NULL, 2, NULL, NULL, ?)`,
      )
      .run(nearLimit, nearLimit, AT);

    // The counter did not move, so this is the refusal itself — not a lost
    // allocation that a retry could fix.
    expect(
      await applyOperatorCreditGrant(database, {
        workspaceId: WORKSPACE,
        amountMicros: 200,
        expiresAt: null,
        reason: "would overflow",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({
      status: "refused",
      reason: "the grant would push the workspace Credit balance outside the safe-integer domain",
    });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_events WHERE source = 'operator'")
        .get(),
    ).toEqual({ n: 1 });
    expect(
      database.raw
        .prepare(
          "SELECT next_sequence FROM billing_event_sequence_counters WHERE workspace_id = ? AND source = 'operator'",
        )
        .get(WORKSPACE),
    ).toEqual({ next_sequence: 2 });
  });

  test("a competing allocation after a prior local event still retries on the next position", async () => {
    const database = db();
    expect(
      (
        await applyOperatorCreditGrant(database, {
          workspaceId: WORKSPACE,
          amountMicros: 1_000,
          expiresAt: null,
          reason: "prior grant",
          actorLogin: "Support-Bot",
          now: AT,
        })
      ).status,
    ).toBe("applied");

    const racing = competeForAllocation(database, async () => {
      expect(
        (
          await applyOperatorCreditGrant(database, {
            workspaceId: WORKSPACE,
            amountMicros: 2_000,
            expiresAt: null,
            reason: "competing writer",
            actorLogin: "Support-Bot",
            now: AT,
          })
        ).status,
      ).toBe("applied");
    });
    expect(
      await applyOperatorPlanOverride(racing.db, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    expect(
      database.raw
        .query("SELECT sequence FROM billing_events WHERE source = 'operator' ORDER BY sequence")
        .all(),
    ).toEqual([{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }]);
  });

  test("a business refusal is surfaced even when a competing allocation commits meanwhile", async () => {
    const database = db();
    expect(
      (
        await applyOperatorCreditGrant(database, {
          workspaceId: WORKSPACE,
          amountMicros: 1_000,
          expiresAt: null,
          reason: "prior grant",
          actorLogin: "Support-Bot",
          now: AT,
        })
      ).status,
    ).toBe("applied");
    const nearLimit = Number.MAX_SAFE_INTEGER - 100;
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('lot-near-limit', 'default', 'comp', ?, ?, NULL, 2, NULL, NULL, ?)`,
      )
      .run(nearLimit, nearLimit, AT);

    // The refusal happens first; a competing operator write then advances the
    // counter before the store classifies the failure.
    const racing = advanceAfterFailedBatch(database, async () => {
      expect(
        await applyOperatorPlanOverride(database, {
          workspaceId: WORKSPACE,
          planId: "pro",
          actorLogin: "Support-Bot",
          now: AT,
        }),
      ).toEqual({ kind: "ok", planId: "pro" });
    });
    expect(
      await applyOperatorCreditGrant(racing.db, {
        workspaceId: WORKSPACE,
        amountMicros: 200,
        expiresAt: null,
        reason: "would overflow",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({
      status: "refused",
      reason: "the grant would push the workspace Credit balance outside the safe-integer domain",
    });
    // One attempt: the business refusal was not reclassified as a lost position.
    expect(racing.batches()).toBe(1);
  });

  test("a retried comp grant keeps one event, grant and audit identity", async () => {
    const database = db();
    const racing = competeForAllocation(database, async () => {
      expect(
        (
          await applyOperatorCreditGrant(database, {
            workspaceId: WORKSPACE,
            amountMicros: 1_000,
            expiresAt: null,
            reason: "competing writer",
            actorLogin: "Support-Bot",
            now: AT,
          })
        ).status,
      ).toBe("applied");
    });

    const granted = await applyOperatorCreditGrant(racing.db, {
      workspaceId: WORKSPACE,
      amountMicros: 5_000_000,
      expiresAt: null,
      reason: "retried grant",
      actorLogin: "Support-Bot",
      now: AT,
    });
    expect(granted.status).toBe("applied");
    const grantId = granted.status === "applied" ? granted.grantId : "";

    // The retry persisted exactly the identities the failed attempt was built
    // with: one event, one lot, one audit row for this grant.
    expect([...racing.operatorIds]).toHaveLength(1);
    expect([...racing.compLotIds]).toEqual([`comp:${grantId}`]);
    const stored = database.raw
      .query<{ source_event_id: string }, []>(
        "SELECT source_event_id FROM billing_events WHERE source = 'operator' ORDER BY sequence",
      )
      .all();
    expect(stored).toHaveLength(2);
    // The retried grant committed the identity the failed attempt was built
    // with; the competing writer's event is its own.
    expect(stored[1]?.source_event_id).toBe([...racing.operatorIds][0]);
    expect(stored[0]?.source_event_id).not.toBe(stored[1]?.source_event_id);
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?")
        .get(`comp:${grantId}`),
    ).toEqual({ n: 1 });
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM platform_audit_events").get(),
    ).toEqual({ n: 2 });
    // The failed attempt's audit id is the one that was stored.
    expect([...racing.auditIds]).toHaveLength(1);
    expect(
      database.raw
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM platform_audit_events WHERE action = 'workspace.credit.grant' AND id = ?",
        )
        .get([...racing.auditIds][0]!),
    ).toEqual({ n: 1 });
  });

  test("a comp grant refuses a non-positive or unsafe amount", async () => {
    const database = db();
    for (const amountMicros of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      const outcome = await applyOperatorCreditGrant(database, {
        workspaceId: WORKSPACE,
        amountMicros,
        expiresAt: null,
        reason: "why not",
        actorLogin: "Support-Bot",
        now: AT,
      });
      expect(outcome).toEqual({
        status: "rejected",
        reason: "a comp grant needs a positive safe-integer micro-Credit amount",
      });
    }
    expect(factsOf(database).lots()).toEqual([]);
  });

  test("the plan override is the one subscription writer and keeps the before/after audit", async () => {
    const database = db();
    const facts = factsOf(database);

    expect(
      await applyOperatorPlanOverride(database, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    expect(facts.subscription()).toMatchObject({ plan_id: "pro", status: "active" });
    expect(facts.audit()).toEqual([
      { action: "workspace.plan.set", detail_json: JSON.stringify({ before: "free", after: "pro" }) },
    ]);
    expect(facts.inbox()).toEqual([
      { source_event_id: expect.stringMatching(/^operator:/) as unknown as string, sequence: 1, outcome: "applied" },
    ]);

    // The admin store entry point delegates to the same writer, not a second one.
    expect(
      await setWorkspacePlan(database, {
        workspaceId: WORKSPACE,
        planId: "unlimited",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "unlimited" });
    expect(facts.subscription()?.plan_id).toBe("unlimited");
    expect(facts.audit()).toHaveLength(2);
  });

  test("an operator event without its operator is refused before any write", async () => {
    const database = db();

    expect(
      await applyBillingEvent(
        database,
        {
          event: {
            version: BILLING_EVENT_VERSION,
            source: "operator",
            sourceEventId: "operator:1",
            workspaceId: WORKSPACE,
            sequence: 1,
            type: "credit.comp_granted",
            occurredAt: AT,
            effectiveAt: AT,
            payload: { grantId: "g-1", amountMicros: 1000, expiresAt: null, reason: "x" },
          },
        },
        NOW,
      ),
    ).toEqual({ kind: "refused", reason: "an operator comp grant needs its operator for audit" });
    expect(factsOf(database).lots()).toEqual([]);
  });

  test("a gateway-sourced operator event is rejected at validation", async () => {
    const database = db();
    const outcome = await applyOn(database, {
      version: BILLING_EVENT_VERSION,
      source: "gateway",
      sourceEventId: "gw-1",
      workspaceId: WORKSPACE,
      sequence: 1,
      type: "credit.comp_granted",
      occurredAt: AT,
      effectiveAt: AT,
      payload: { grantId: "g-1", amountMicros: 1000, expiresAt: null, reason: "x" },
    });

    expect(outcome).toEqual({ kind: "rejected", code: "source", field: "source" });
    expect(factsOf(database).count("SELECT COUNT(*) AS n FROM billing_events")).toBe(0);
  });
});

/**
 * A D1 face whose first `times` batches each run `before` — the competing writer
 * that lands between the caller's preparation reads and its atomic write.
 */
function raceBeforeBatch(database: TestD1, before: () => unknown, times = 1): D1Like {
  let fired = 0;
  return {
    prepare: (query: string): D1StatementLike => database.prepare(query),
    async batch(statements: D1StatementLike[]) {
      if (fired < times) {
        fired += 1;
        await before();
      }
      return database.batch(statements);
    },
  };
}

/**
 * A D1 face whose FIRST batch records the operator/comp identities it was
 * built with, then runs `before` — the competing writer that consumes the
 * position this attempt prepared against — before executing the attempt. The
 * allocation's compare-and-set therefore fails, which is the real contention
 * the store retries; later attempts use the fresh opening value. The recorded
 * identities are what a stable retry must reuse.
 */
function competeForAllocation(
  database: TestD1,
  before: () => Promise<unknown>,
): {
  db: D1Like;
  operatorIds: Set<string>;
  compLotIds: Set<string>;
  auditIds: Set<string>;
} {
  const operatorIds = new Set<string>();
  const compLotIds = new Set<string>();
  const auditIds = new Set<string>();
  let lost = false;
  return {
    operatorIds,
    compLotIds,
    auditIds,
    db: {
      prepare(query: string): D1StatementLike {
        const statement = database.prepare(query);
        const audit = query.includes("INSERT INTO platform_audit_events");
        const handle: D1StatementLike = {
          bind(...values: unknown[]) {
            for (const value of values) {
              if (typeof value !== "string") continue;
              if (value.startsWith("operator:")) operatorIds.add(value);
              if (value.startsWith("comp:")) compLotIds.add(value);
            }
            if (audit && typeof values[0] === "string") auditIds.add(values[0]);
            statement.bind(...values);
            return handle;
          },
          first<T = Record<string, unknown>>() {
            return statement.first<T>();
          },
          all<T = Record<string, unknown>>() {
            return statement.all<T>();
          },
          run<T = Record<string, unknown>>() {
            return statement.run<T>();
          },
        };
        return handle;
      },
      async batch(statements: D1StatementLike[]) {
        if (!lost) {
          lost = true;
          await before();
        }
        return database.batch(statements);
      },
    },
  };
}

/**
 * A D1 face that runs `before` once, immediately before an `ignored_stale`
 * receipt insert executes — the competing delivery that takes the slot between
 * the ordering read and the write.
 */
function raceStaleReceipt(database: TestD1, before: () => Promise<unknown>): D1Like {
  let pending: Promise<unknown> | null = null;
  return {
    prepare(query: string): D1StatementLike {
      const statement = database.prepare(query);
      const handle: D1StatementLike = {
        bind(...values: unknown[]) {
          statement.bind(...values);
          if (pending === null && values.includes("ignored_stale")) pending = before();
          return handle;
        },
        first<T = Record<string, unknown>>() {
          return statement.first<T>();
        },
        all<T = Record<string, unknown>>() {
          return statement.all<T>();
        },
        async run<T = Record<string, unknown>>() {
          if (pending !== null) {
            const settling = pending;
            pending = null;
            await settling;
          }
          return statement.run<T>();
        },
      };
      return handle;
    },
    batch: (statements) => database.batch(statements),
  };
}

/**
 * A D1 face that runs `after` once when a batch has already failed and then
 * rethrows the original error — a competing allocation committing between a
 * refused attempt and its classification. `batches()` proves whether the store
 * retried the write.
 */
function advanceAfterFailedBatch(
  database: TestD1,
  after: () => Promise<unknown>,
): { db: D1Like; batches: () => number } {
  let batches = 0;
  let advanced = false;
  return {
    db: {
      prepare: (query: string): D1StatementLike => database.prepare(query),
      async batch(statements: D1StatementLike[]) {
        batches += 1;
        try {
          return await database.batch(statements);
        } catch (err) {
          if (!advanced) {
            advanced = true;
            await after();
          }
          throw err;
        }
      },
    },
    batches: () => batches,
  };
}

/** A real FEFO consumption, written through the production composer. */
async function consume(database: TestD1, micros: number): Promise<void> {
  database.raw
    .prepare(
      `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at, rp)
       VALUES ('review-race', 1, 'exec-race', ?, ?, 10)`,
    )
    .run(WORKSPACE, AT);
  const prepared = await creditDebitStatements(database, {
    workspaceId: WORKSPACE,
    executionToken: "exec-race",
    reviewId: "review-race",
    seq: 1,
    amountMicros: micros,
    now: AT,
  });
  await database.batch(prepared.statements);
}

describe("financial effects are decided at the write clock", () => {
  test("a review debit between the refund allocation and its batch aborts the whole refund", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());

    const racing = raceBeforeBatch(database, () => consume(database, 10));
    const partial = refund({ kind: "partial", amountCents: 1000, cumulativeAmountCents: 1000 });

    await expect(applyOn(racing, partial)).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );

    // No partial application: no receipt, no cumulative, no revocation.
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-1"]);
    expect(facts.subscription()?.refunded_cents).toBe(0);
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toEqual([]);

    // The retry allocates against the balance that is actually there.
    expect(await applyOn(database, partial)).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });
    const lot = facts
      .lots()
      .find((candidate) => candidate.id === `subscription:${WORKSPACE}:sub-1:${AT}`);
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(lot?.remaining_micros).toBe(499_999_995);
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toEqual([
      {
        id: revocationId("gateway", "evt-refund-1", `subscription:${WORKSPACE}:sub-1:${AT}`),
        lot_id: `subscription:${WORKSPACE}:sub-1:${AT}`,
        kind: "revoke",
        amount_micros: -499_999_995,
      },
    ]);
  });
});

describe("inbox ordering and duplicate classification are decided at the write", () => {
  test("an older state change that loses the ordering race is a conflict, not an overwrite", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    // The older decision prepared against max(sequence)=1, then a newer
    // past_due commits first. The older `recovered` must not clear it.
    const racing = raceBeforeBatch(database, () =>
      applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 })),
    );
    expect(
      await applyOn(
        racing,
        lifecycle("subscription.recovered", { sourceEventId: "evt-rec", sequence: 2 }),
      ),
    ).toEqual({ kind: "conflict" });

    expect(facts.subscription()?.payment_status).toBe("past_due");
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-1", "evt-pd"]);

    // Retried, it is now plainly stale: recorded once, still no effect.
    expect(
      await applyOn(database, lifecycle("subscription.recovered", { sourceEventId: "evt-rec", sequence: 2 })),
    ).toEqual({ kind: "ignored_stale", sequence: 2 });
    expect(facts.subscription()?.payment_status).toBe("past_due");
    expect(facts.inbox().map((row) => row.outcome)).toEqual(["applied", "ignored_stale", "applied"]);
  });

  test("a stale receipt whose identity another delivery stored is a duplicate, not stale", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started({ sequence: 5 }));
    const stale = started({ sourceEventId: "evt-stale", sequence: 3, subscriptionRef: "sub-old" });

    // The competing delivery records the same identity between the ordering
    // read and the receipt insert.
    const racing = raceStaleReceipt(database, () => applyOn(database, stale));
    expect(await applyOn(racing, stale)).toEqual({ kind: "duplicate", sequence: 3 });
    expect(facts.inbox().filter((row) => row.source_event_id === "evt-stale")).toHaveLength(1);
  });

  test("a stale receipt that loses its free slot to another delivery is a conflict", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started({ sequence: 5 }));

    const racing = raceStaleReceipt(database, () =>
      applyOn(database, started({ sourceEventId: "evt-other", sequence: 3, subscriptionRef: "sub-other" })),
    );
    expect(
      await applyOn(
        racing,
        started({ sourceEventId: "evt-stale", sequence: 3, subscriptionRef: "sub-old" }),
      ),
    ).toEqual({ kind: "conflict" });
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-other", "evt-1"]);
  });

  test("a lost counter race retries the complete operator write on the next position", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    // A competing operator write commits its own event first and the caller's
    // batch is then refused as a lost allocation: the retry rebuilds the same
    // event identity on the next position.
    const racing = competeForAllocation(database, async () => {
      const competing = await applyOperatorCreditGrant(database, {
        workspaceId: WORKSPACE,
        amountMicros: 1_000_000,
        expiresAt: null,
        reason: "competing writer",
        actorLogin: "Support-Bot",
        now: AT,
      });
      expect(competing.status).toBe("applied");
    });
    expect(
      await applyOperatorPlanOverride(racing.db, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).toEqual({ kind: "ok", planId: "pro" });

    // The gateway stream is untouched, and the operator stream is gapless:
    // the competing grant holds 1 and the retried override holds 2.
    expect(
      database.raw
        .query("SELECT source, sequence, outcome FROM billing_events ORDER BY source, sequence")
        .all(),
    ).toEqual([
      { source: "gateway", sequence: 1, outcome: "applied" },
      { source: "operator", sequence: 1, outcome: "applied" },
      { source: "operator", sequence: 2, outcome: "applied" },
    ]);
    expect(facts.subscription()).toMatchObject({ plan_id: "pro", cancel_at_period_end: 0 });
    // One event and one audit row: the retry reused the failed attempt's
    // identities, and the failed batch left nothing behind.
    expect([...racing.operatorIds]).toHaveLength(1);
    expect(
      database.raw
        .query("SELECT source_event_id FROM billing_events WHERE source = 'operator' AND sequence = 2")
        .get(),
    ).toEqual({ source_event_id: [...racing.operatorIds][0] });
    expect(facts.audit()).toHaveLength(2);
    // The failed attempt's audit id is the one that was stored.
    expect([...racing.auditIds]).toHaveLength(1);
    expect(
      database.raw
        .query<{ id: string }, []>(
          "SELECT id FROM platform_audit_events WHERE action = 'workspace.plan.set'",
        )
        .all(),
    ).toEqual([{ id: [...racing.auditIds][0]! }]);
  });
});

describe("deferred activation never overwrites a newer decision", () => {
  test("a newer deferral that applied first supersedes the older one it outranks", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    // The older renewal (sequence 2) is due LAST; the replacement (sequence 3)
    // is due first and therefore applies first.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-a",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: NEXT_END,
          periodEnd: "2027-03-05T00:00:00.000Z",
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 2, dueAt: NEXT_END });
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-b",
          sequence: 3,
          subscriptionRef: "sub-2",
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 3, dueAt: PERIOD_END });

    expect(await applyDueBillingEvents(database, new Date(NEXT_END))).toEqual({
      examined: 2,
      applied: 1,
      superseded: 1,
      stillDeferred: 0,
    });

    // The younger decision stands and the older period never activates.
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-2",
      current_period_start: PERIOD_END,
    });
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${NEXT_END}`)).toBe(false);
    const older = database.raw
      .query<{ applied_at: string | null; superseded_at: string | null }, [string]>(
        `SELECT applied_at, superseded_at FROM billing_deferred_events WHERE source_event_id = ?`,
      )
      .get("evt-a");
    expect(older).toEqual({ applied_at: null, superseded_at: NEXT_END });
  });

  test("a decision committed after the scan's read makes the activation batch inert", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    const racing = raceBeforeBatch(database, () =>
      applyOn(
        database,
        started({
          sourceEventId: "evt-swap",
          sequence: 3,
          subscriptionRef: "sub-2",
          periodStart: AT,
          periodEnd: PERIOD_END,
        }),
      ),
    );
    expect(await applyDueBillingEvents(racing, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });

    // The later replacement was not overwritten by the older deferral.
    expect(facts.subscription()).toMatchObject({ subscription_ref: "sub-2" });
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(
      database.raw
        .query<{ applied_at: string | null; superseded_at: string | null }, []>(
          "SELECT applied_at, superseded_at FROM billing_deferred_events",
        )
        .get(),
    ).toEqual({ applied_at: null, superseded_at: PERIOD_END });
  });
});

describe("subscription grant identity is tenant-scoped", () => {
  test("two tenants naming the same reference each get their own included lot", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
         VALUES ('ws-2', 'ws-2', 'Second', NULL, ?, NULL)`,
      )
      .run(AT);
    await applyOn(database, started());

    expect(
      await applyBillingEvent(
        database,
        { event: { ...started(), workspaceId: "ws-2", sourceEventId: "evt-ws2" } },
        NOW,
      ),
    ).toEqual({ kind: "applied", sequence: 1, type: "subscription.started" });

    // Each workspace owns its own grant; neither one's accepted reference mints
    // into, or suppresses, the other's allowance.
    const lots = database.raw
      .query<{ id: string; workspace_id: string; remaining_micros: number }, []>(
        "SELECT id, workspace_id, remaining_micros FROM billing_credit_lots ORDER BY workspace_id",
      )
      .all();
    expect(lots).toEqual([
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, workspace_id: WORKSPACE, remaining_micros: INCLUDED_MICROS },
      { id: `subscription:ws-2:sub-1:${AT}`, workspace_id: "ws-2", remaining_micros: INCLUDED_MICROS },
    ]);
    const entries = database.raw
      .query<{ workspace_id: string; lot_id: string | null }, []>(
        "SELECT workspace_id, lot_id FROM billing_credit_entries WHERE kind = 'grant' ORDER BY workspace_id",
      )
      .all();
    expect(entries).toEqual([
      { workspace_id: WORKSPACE, lot_id: `subscription:${WORKSPACE}:sub-1:${AT}` },
      { workspace_id: "ws-2", lot_id: `subscription:ws-2:sub-1:${AT}` },
    ]);
  });
});

describe("a period-end correction moves the included lot with it", () => {
  test("an accepted extension keeps the allowance spendable, a shortening stops it", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const lotId = `subscription:${WORKSPACE}:sub-1:${AT}`;
    const afterOriginalEnd = new Date("2027-01-10T00:00:00.000Z");
    expect((await readCreditBalance(database, WORKSPACE, afterOriginalEnd)).availableMicros).toBe(0);

    // A same-period re-announcement with a later end extends both facts.
    expect(await applyOn(database, started({ sourceEventId: "evt-extend", sequence: 2, periodEnd: NEXT_END }))).toEqual({
      kind: "applied",
      sequence: 2,
      type: "subscription.started",
    });
    expect(facts.subscription()?.current_period_end).toBe(NEXT_END);
    expect(
      database.raw
        .query<{ expires_at: string }, [string]>("SELECT expires_at FROM billing_credit_lots WHERE id = ?")
        .get(lotId),
    ).toEqual({ expires_at: NEXT_END });
    expect((await readCreditBalance(database, WORKSPACE, afterOriginalEnd)).availableMicros).toBe(INCLUDED_MICROS);

    // A later shortening correction stops it at the corrected end.
    await applyOn(database, started({ sourceEventId: "evt-shorten", sequence: 3, periodEnd: PERIOD_END }));
    expect(facts.subscription()?.current_period_end).toBe(PERIOD_END);
    expect((await readCreditBalance(database, WORKSPACE, afterOriginalEnd)).availableMicros).toBe(0);
  });
});

/**
 * A D1 face whose marked read first awaits `before` — the competing write that
 * lands between two of the caller's preparation reads.
 */
function raceBeforeRead(database: TestD1, marker: string, before: () => Promise<void>): D1Like {
  return {
    prepare(query: string): D1StatementLike {
      const statement = database.prepare(query);
      if (!query.includes(marker)) return statement;
      const raced = before();
      const await_ = <T>(run: () => Promise<T>): Promise<T> => raced.then(run);
      const wrap = (bound: D1StatementLike): D1StatementLike => ({
        bind: (...values: unknown[]): D1StatementLike => wrap(bound.bind(...values)),
        first: <T,>() => await_(() => bound.first<T>()),
        all: <T,>() => await_(() => bound.all<T>()),
        run: <T,>() => await_(() => bound.run<T>()),
      });
      return wrap(statement);
    },
    batch: (statements: D1StatementLike[]) => database.batch(statements),
  };
}

describe("a refund is decided from the period and predecessor it validated", () => {
  test("a smaller refund committed between the two reads aborts the stale allocation", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());

    // The cumulative and the period are read first; the smaller refund lands
    // before the lot read, so the prepared delta and allowance disagree.
    const racing = raceBeforeRead(
      database,
      "SELECT id, remaining_micros FROM billing_credit_lots",
      () =>
        applyOn(
          database,
          refund({ sourceEventId: "ref-small", sequence: 2, kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }),
        ).then(() => undefined),
    );
    const bigger = refund({
      sourceEventId: "ref-big",
      sequence: 3,
      kind: "partial",
      amountCents: 1000,
      cumulativeAmountCents: 1000,
    });
    await expect(applyOn(racing, bigger)).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );

    // Only the smaller refund's effect survived the rollback.
    expect(facts.subscription()?.refunded_cents).toBe(500);
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-1", "ref-small"]);

    // The retry derives delta and allowance from the balance that is there.
    expect(await applyOn(database, bigger)).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(
      facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${AT}`)?.remaining_micros,
    ).toBe(500_000_000);
  });

  test("a deferred renewal that activates first protects the successor period", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    // The refund prepared against period A; the scheduled activation lands
    // before its batch without adding an inbox sequence.
    const racing = raceBeforeBatch(database, () => applyDueBillingEvents(database, new Date(PERIOD_END)));
    await expect(applyOn(racing, refund({ sequence: 3 }))).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );

    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-1",
      current_period_start: PERIOD_END,
      status: "active",
      refunded_cents: 0,
    });
    expect(
      facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros,
    ).toBe(INCLUDED_MICROS);

    // Retried, the refund names a period that is no longer live.
    expect(await applyOn(database, refund({ sequence: 4 }))).toEqual({ kind: "ignored_stale", sequence: 4 });
    expect(facts.subscription()).toMatchObject({ status: "active", refunded_cents: 0 });
  });
});

describe("the receipt guard proves this batch owns the insert", () => {
  test("an overlapping same-identity delivery cannot apply its own payload", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    const winner = started({ sourceEventId: "evt-overlap", sequence: 2, periodEnd: NEXT_END });
    const racing = raceBeforeBatch(database, () => applyOn(database, winner));
    const loser = started({
      sourceEventId: "evt-overlap",
      sequence: 2,
      periodEnd: "2027-01-20T00:00:00.000Z",
    });

    expect(await applyOn(racing, loser)).toEqual({ kind: "conflict" });

    // The winner's receipt and its effect stand; the loser wrote nothing.
    expect(facts.subscription()?.current_period_end).toBe(NEXT_END);
    const rows = database.raw
      .query<{ payload: string }, []>(`SELECT payload FROM billing_events WHERE source_event_id = 'evt-overlap'`)
      .all();
    expect(rows).toHaveLength(1);
    expect((JSON.parse(rows[0]!.payload) as { periodEnd: string }).periodEnd).toBe(NEXT_END);
  });
});

describe("an eligible renewal carries the payment state at its write", () => {
  test("a past_due committed after the scan's reads is preserved", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    const racing = raceBeforeBatch(database, () =>
      applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 })),
    );
    expect(await applyDueBillingEvents(racing, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });

    // The period advanced, the payment problem did not.
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "past_due",
      grace_until: "2026-12-08T00:00:00.000Z",
    });
  });

  test("a recovery committed after the scan's reads is preserved too", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    await applyOn(
      database,
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd", sequence: 3 }));

    const racing = raceBeforeBatch(database, () =>
      applyOn(database, lifecycle("subscription.recovered", { sourceEventId: "evt-rec", sequence: 4 })),
    );
    await applyDueBillingEvents(racing, new Date(PERIOD_END));

    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      payment_status: "current",
      grace_until: null,
    });
  });
});

describe("an expiry sweep shares one current-deadline fact", () => {
  test("an extension that wins the race leaves no expiry entry, and later expires once", async () => {
    const database = db();
    const facts = factsOf(database);
    const SOON = "2026-12-06T00:00:00.000Z";
    await applyOn(database, started({ periodEnd: SOON }));
    const lotId = `subscription:${WORKSPACE}:sub-1:${AT}`;

    const racing = raceBeforeBatch(database, () =>
      applyOn(database, started({ sourceEventId: "evt-extend", sequence: 2, periodEnd: NEXT_END })),
    );
    expect(await expireCreditLots(racing, new Date("2026-12-06T01:00:00.000Z"))).toBe(0);

    // Neither half of the expiry pair applied: no ledger claim, intact balance.
    expect(facts.entries().filter((entry) => entry.kind === "expire")).toEqual([]);
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(INCLUDED_MICROS);

    // Past the corrected end both halves apply together, exactly once.
    expect(await expireCreditLots(database, new Date(NEXT_END))).toBe(1);
    expect(facts.entries().filter((entry) => entry.kind === "expire")).toEqual([
      { id: `expire:${lotId}`, lot_id: lotId, kind: "expire", amount_micros: -INCLUDED_MICROS },
    ]);
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(0);
    expect(await expireCreditLots(database, new Date(NEXT_END))).toBe(0);
  });
});

describe("a refund proves its own revocation, not a coincidental balance", () => {
  test("a debit equal to the prepared revocation aborts the refund and retries correctly", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());

    // 1 000 000 000 unused, 50 % refund: the prepared revocation is 500 000 000.
    // The racing debit spends EXACTLY that, so the final balance would match the
    // prepared expectation even though this refund wrote no revocation.
    const racing = raceBeforeBatch(database, () => consume(database, 500_000_000));
    const partial = refund({ kind: "partial", amountCents: 1000, cumulativeAmountCents: 1000 });
    await expect(applyOn(racing, partial)).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );

    // No receipt, no cumulative, no revocation: only the debit happened.
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-1"]);
    expect(facts.subscription()?.refunded_cents).toBe(0);
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toEqual([]);

    // The retry revokes half of what is actually left.
    expect(await applyOn(database, partial)).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(
      facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${AT}`)?.remaining_micros,
    ).toBe(250_000_000);
  });

  test("a later delivery of the same refund id journals its own revocation", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    const lotId = `subscription:${WORKSPACE}:sub-1:${AT}`;

    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "evt-r1",
          refundId: "refund-shared",
          sequence: 2,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 500,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 2, type: "subscription.refunded" });
    expect(facts.subscription()?.refunded_cents).toBe(500);
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(750_000_000);

    // A different transport identity carrying the same business refund id and
    // a higher cumulative is a further refund state, and it must leave its own
    // ledger evidence instead of reusing the first delivery's row.
    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "evt-r2",
          refundId: "refund-shared",
          sequence: 3,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 3, type: "subscription.refunded" });
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(500_000_000);
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toEqual([
      {
        id: revocationId("gateway", "evt-r1", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -250_000_000,
      },
      {
        id: revocationId("gateway", "evt-r2", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -250_000_000,
      },
    ]);

    // The same business id delivered again with the same cumulative changes
    // nothing: the delta is already accounted for.
    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "evt-r3",
          refundId: "refund-shared",
          sequence: 4,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(500_000_000);
  });
});

describe("a deferred replacement never borrows another subscription's grace", () => {
  test("an active past-due successor does not lend its grace to the replaced reference", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    // A goes past due, then B replaces it at the period boundary and goes past
    // due with its own (later) grace deadline.
    await applyOn(database, lifecycle("subscription.past_due", { sourceEventId: "evt-pd-a", sequence: 2 }));
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-1",
      payment_status: "past_due",
      grace_until: "2026-12-08T00:00:00.000Z",
    });
    await applyOn(
      database,
      started({
        sourceEventId: "evt-b",
        sequence: 3,
        subscriptionRef: "sub-2",
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
      { now: new Date(PERIOD_END) },
    );
    await applyOn(
      database,
      {
        version: BILLING_EVENT_VERSION,
        source: "gateway",
        sourceEventId: "evt-pd-b",
        workspaceId: WORKSPACE,
        sequence: 4,
        type: "subscription.past_due",
        occurredAt: PERIOD_END,
        effectiveAt: PERIOD_END,
        payload: { subscriptionRef: "sub-2" },
      },
      { now: new Date(PERIOD_END) },
    );
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-2",
      payment_status: "past_due",
      grace_until: "2027-01-08T00:00:00.000Z",
    });

    // A returns for a NEW period, announced early and therefore deferred. Its
    // historical past_due and B's live grace are both irrelevant to it.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-a-next",
          sequence: 5,
          subscriptionRef: "sub-1",
          periodStart: NEXT_END,
          periodEnd: "2027-03-05T00:00:00.000Z",
        }),
        { now: new Date(PERIOD_END) },
      ),
    ).toEqual({ kind: "deferred", sequence: 5, dueAt: NEXT_END });

    expect(await applyDueBillingEvents(database, new Date(NEXT_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });

    // The replacement starts current with no inherited grace.
    expect(facts.subscription()).toMatchObject({
      subscription_ref: "sub-1",
      current_period_start: NEXT_END,
      status: "active",
      payment_status: "current",
      grace_until: null,
    });
    expect(
      facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${NEXT_END}`)?.remaining_micros,
    ).toBe(INCLUDED_MICROS);
  });
});

describe("the revocation proof is scoped to the exact delivery", () => {
  test("a longer delivery id is neither blocked by nor counted as the shorter delivery's ref", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    const lotId = `subscription:${WORKSPACE}:sub-1:${AT}`;

    // `evt-r:1` is a legal transport id whose raw text starts with `evt-r`.
    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "evt-r:1",
          refundId: "refund-a",
          sequence: 2,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 500,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 2, type: "subscription.refunded" });

    // The shorter, later delivery writes 250 000 000 of its own. A raw prefix
    // would recount the historical row as well (500 000 000) and refuse this.
    expect(
      await applyOn(
        database,
        refund({
          sourceEventId: "evt-r",
          refundId: "refund-b",
          sequence: 3,
          kind: "partial",
          amountCents: 500,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 3, type: "subscription.refunded" });
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(500_000_000);
    // Ordered by id: the framed 5-character component sorts before the
    // 7-character one, which is also proof the two rows are distinct.
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toEqual([
      {
        id: revocationId("gateway", "evt-r", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -250_000_000,
      },
      {
        id: revocationId("gateway", "evt-r:1", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -250_000_000,
      },
    ]);
  });

  test("a historical revocation of the expected amount cannot excuse a matching-debit race", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    const lotId = `subscription:${WORKSPACE}:sub-1:${AT}`;

    // History under `evt-r:1` revokes exactly the 250 000 000 the next refund
    // will expect, so a raw prefix would let it stand in for that revocation.
    await applyOn(
      database,
      refund({
        sourceEventId: "evt-r:1",
        refundId: "refund-a",
        sequence: 2,
        kind: "partial",
        amountCents: 500,
        cumulativeAmountCents: 500,
      }),
    );

    // The debit lands before the refund batch and spends exactly the prepared
    // revocation, so the refund writes none of its own rows.
    const racing = raceBeforeBatch(database, () => consume(database, 250_000_000));
    const current = refund({
      sourceEventId: "evt-r",
      refundId: "refund-b",
      sequence: 3,
      kind: "partial",
      amountCents: 500,
      cumulativeAmountCents: 1000,
    });
    await expect(applyOn(racing, current)).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );

    // Only the historical delivery has ledger evidence; the receipt did not land.
    expect(facts.subscription()?.refunded_cents).toBe(500);
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-1", "evt-r:1"]);
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toEqual([
      {
        id: revocationId("gateway", "evt-r:1", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -250_000_000,
      },
    ]);
    expect(facts.lots().find((lot) => lot.id === lotId)?.remaining_micros).toBe(500_000_000);

    // The retry revokes from the live 500 000 000: cumulative 1 000 of 2 000
    // with 1 500 cents of remaining value → another 250 000 000.
    expect(await applyOn(database, current)).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });
    expect(facts.subscription()?.refunded_cents).toBe(1000);
    expect(facts.entries().filter((entry) => entry.kind === "revoke")).toHaveLength(2);
  });
});

describe("a deferred period proves its price before it is acknowledged", () => {
  test("a first paid period deferred near its start stays priceable after the window", async () => {
    const database = db();
    const start = new Date(NOW.getTime() + 3 * 60_000).toISOString();
    const end = new Date(Date.parse(start) + 31 * 24 * 3_600_000).toISOString();

    expect(await applyOn(database, started({ periodStart: start, periodEnd: end }))).toEqual({
      kind: "deferred",
      sequence: 1,
      dueAt: start,
    });
    // The terms are pinned by the acknowledgement, not by the later scan.
    expect(
      database.raw
        .query("SELECT rp_per_credit FROM billing_catalog_versions WHERE plan_id = 'pro' AND effective_from = ?")
        .get(start),
    ).toEqual({ rp_per_credit: 20 });

    // The scan runs fifteen minutes after the period began: the first-snapshot
    // window has closed, but the period the event named is already priced.
    const scan = await applyDueBillingEvents(database, new Date(Date.parse(start) + 15 * 60_000));
    expect(scan).toEqual({ examined: 1, applied: 1, superseded: 0, stillDeferred: 0 });
    expect(
      database.raw
        .query("SELECT expires_at, remaining_micros FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:${WORKSPACE}:sub-1:${start}`),
    ).toEqual({ expires_at: end, remaining_micros: INCLUDED_MICROS });
  });

  test("a future first period without provable terms is refused, not deferred", async () => {
    const database = db();
    const start = new Date(NOW.getTime() + 30 * 60_000).toISOString();
    const outcome = await applyOn(database, started({ periodStart: start }));

    expect(outcome.kind).toBe("refused");
    // Nothing is acknowledged: the sender can still repair the event.
    expect(factsOf(database).inbox()).toEqual([]);
    for (const table of ["billing_deferred_events", "billing_catalog_versions"]) {
      expect(
        database.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get(),
        table,
      ).toEqual({ n: 0 });
    }
  });

  test("a quota profile effective at the deferred period is pinned before activation", async () => {
    const database = db();
    await applyOn(database, started());
    database.raw
      .prepare(
        `INSERT INTO quota_profiles (
           id, version, effective_from, base_quick, base_standard, base_deep,
           rp_per_credit, byok_rate_bps, notes, created_at, created_by
         ) VALUES ('quota-deferred', 99, ?, 1, 2, 6, 10, 900, NULL, ?, 'test')`,
      )
      .run(PERIOD_END, AT);
    database.raw
      .prepare("INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-deferred', 'pro', 20000)")
      .run();

    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-early",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 2, dueAt: PERIOD_END });

    // The profile that will judge the period is frozen into its snapshot at
    // acknowledgement, so authorization and settlement can no longer disagree.
    expect(
      database.raw
        .query(
          `SELECT rp_per_credit, byok_rate_bps, included_credit_micros
             FROM billing_catalog_versions WHERE plan_id = 'pro' AND effective_from = ?`,
        )
        .get(PERIOD_END),
    ).toEqual({ rp_per_credit: 10, byok_rate_bps: 900, included_credit_micros: 2_000_000_000 });
  });
});

/**
 * A member and a pending invite, so a retirement's non-billing half has
 * something to tear down: a batch that stopped sharing one transaction with the
 * allocation would leave one of them behind.
 */
function seedTenantPeople(database: TestD1): void {
  database.raw
    .prepare(
      "INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES ('u-member', 'member-a', 'member', ?, NULL)",
    )
    .run(AT);
  database.raw
    .prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, 'u-member', 'member', ?)",
    )
    .run(WORKSPACE, AT);
  database.raw
    .prepare(
      `INSERT INTO workspace_invites (id, workspace_id, github_login, role, status, invited_by, created_at, expires_at)
       VALUES ('invite-a', ?, 'pending-a', 'member', 'pending', NULL, ?, ?)`,
    )
    .run(WORKSPACE, AT, PERIOD_END);
}

describe("a retirement committed before the write is terminal", () => {
  /**
   * A database whose next batch first commits a workspace retirement, so the
   * delivery being applied has already passed every pre-read.
   */
  function retireBeforeBatch(database: TestD1): TestD1 {
    let injected = false;
    return new Proxy(database, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1StatementLike[]) => {
            if (!injected) {
              injected = true;
              expect(
                await deleteWorkspace(
                  database,
                  WORKSPACE,
                  new Date(NOW.getTime() + 3_600_000).toISOString(),
                  "saas",
                ),
              ).toBe("deleted");
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as TestD1;
  }

  test("an in-flight live renewal cannot write a receipt or reactivate the subscription", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const renewalStart = new Date(NOW.getTime() + 24 * 3_600_000).toISOString();
    const renewalEnd = new Date(Date.parse(renewalStart) + 31 * 24 * 3_600_000).toISOString();

    const outcome = await applyOn(
      retireBeforeBatch(database),
      started({
        sourceEventId: "evt-renew",
        type: "subscription.renewed",
        sequence: 3,
        periodStart: renewalStart,
        periodEnd: renewalEnd,
      }),
      { now: new Date(NOW.getTime() + 2 * 24 * 3_600_000) },
    );

    expect(outcome.kind).toBe("refused");
    // The retirement owns the first SYSTEM position, not a gateway one: no
    // row for the renewal exists, and the subscription stayed terminal.
    expect(
      database.raw
        .query("SELECT source, source_event_id, sequence, outcome FROM billing_events ORDER BY source, sequence")
        .all(),
    ).toEqual([
      { source: "gateway", source_event_id: "evt-1", sequence: 1, outcome: "applied" },
      { source: "system", source_event_id: "system:retire:default", sequence: 1, outcome: "applied" },
    ]);
    expect(facts.subscription()).toMatchObject({
      status: "expired",
      subscription_ref: "sub-1",
      current_period_start: AT,
      current_period_end: PERIOD_END,
    });
    expect(
      facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${renewalStart}`),
    ).toBe(false);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_deferred_events").get(),
    ).toEqual({ n: 0 });
  });

  test("an in-flight early delivery cannot schedule a new deferral", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());

    const outcome = await applyOn(
      retireBeforeBatch(database),
      started({
        sourceEventId: "evt-early",
        type: "subscription.renewed",
        sequence: 3,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    expect(outcome.kind).toBe("refused");
    expect(
      database.raw
        .query("SELECT source, source_event_id, sequence, outcome FROM billing_events ORDER BY source, sequence")
        .all(),
    ).toEqual([
      { source: "gateway", source_event_id: "evt-1", sequence: 1, outcome: "applied" },
      { source: "system", source_event_id: "system:retire:default", sequence: 1, outcome: "applied" },
    ]);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_deferred_events").get(),
    ).toEqual({ n: 0 });
    expect(facts.subscription()).toMatchObject({ status: "expired", current_period_start: AT });
  });

  test("a repeated retirement batch writes no second system position", async () => {
    const database = db();
    // A paid row is what a retirement has to close; the Free fixture has none.
    await applyOn(database, started());
    await database.batch(await workspaceRetirementBillingStatements(database, WORKSPACE, AT));
    const afterFirst = {
      inbox: database.raw
        .query(
          "SELECT source, source_event_id, sequence FROM billing_events WHERE source = 'system' ORDER BY sequence",
        )
        .all(),
      counter: database.raw
        .query(
          "SELECT next_sequence FROM billing_event_sequence_counters WHERE workspace_id = ? AND source = 'system'",
        )
        .get(WORKSPACE),
    };
    expect(afterFirst).toEqual({
      inbox: [{ source: "system", source_event_id: "system:retire:default", sequence: 1 }],
      counter: { next_sequence: 2 },
    });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_admission_order WHERE source = 'system'")
        .get(),
    ).toEqual({ n: 1 });

    // Every statement re-runs its own guard, so a replay burns no position.
    await database.batch(await workspaceRetirementBillingStatements(database, WORKSPACE, AT));
    expect(
      database.raw
        .query(
          "SELECT source, source_event_id, sequence FROM billing_events WHERE source = 'system' ORDER BY sequence",
        )
        .all(),
    ).toEqual(afterFirst.inbox);
    expect(
      database.raw
        .query(
          "SELECT next_sequence FROM billing_event_sequence_counters WHERE workspace_id = ? AND source = 'system'",
        )
        .get(WORKSPACE),
    ).toEqual(afterFirst.counter);
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_admission_order WHERE source = 'system'")
        .get(),
    ).toEqual({ n: 1 });
  });

  test("a retirement receipt that lands nowhere rolls the whole batch back", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    // Another system event already owns the position this retirement would take.
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, type, occurred_at,
           effective_at, payload, payload_hash, outcome, received_at
         ) VALUES ('system', 'evt-system-holder', ?, 1, 'subscription.expired', ?, ?, '{}', 'h', 'applied', ?)`,
      )
      .run(WORKSPACE, AT, AT, AT);
    const before = { subscription: facts.subscription(), lots: facts.lots() };

    await expect(
      database.batch(await workspaceRetirementBillingStatements(database, WORKSPACE, AT)),
    ).rejects.toThrow(/NOT NULL constraint failed: billing_events\.sequence/);

    // The receipt ownership sentinel took the subscription, the lots, the
    // counter and the admission row with it.
    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_sequence_counters WHERE source = 'system'")
        .get(),
    ).toEqual({ n: 0 });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_admission_order WHERE source = 'system'")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("a lost retirement allocation is retried and consumes exactly one system position", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    seedTenantPeople(database);
    const before = { subscription: facts.subscription(), lots: facts.lots() };

    const racing = raceBeforeBatch(database, () => {
      // A competing system writer takes position 1 after the retirement's
      // opening read, so the first attempt's compare-and-set lands zero rows
      // and its sentinel aborts the whole deletion.
      database.raw
        .prepare(
          `INSERT INTO billing_events (
             source, source_event_id, workspace_id, sequence, type, occurred_at,
             effective_at, payload, payload_hash, outcome, received_at
           ) VALUES ('system', 'evt-system-holder', ?, 1, 'subscription.expired', ?, ?, '{}', 'h', 'applied', ?)`,
        )
        .run(WORKSPACE, AT, AT, AT);
      database.raw
        .prepare(
          "INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence) VALUES (?, 'system', 2)",
        )
        .run(WORKSPACE);
    });

    expect(
      await deleteWorkspace(racing, WORKSPACE, new Date(NOW.getTime() + 3_600_000).toISOString(), "saas"),
    ).toBe("deleted");

    // One retirement event, at the position after the holder's: the retry read
    // the counter again and left the competitor's position alone.
    expect(
      database.raw
        .query("SELECT source_event_id, sequence FROM billing_events WHERE source = 'system' ORDER BY sequence")
        .all(),
    ).toEqual([
      { source_event_id: "evt-system-holder", sequence: 1 },
      { source_event_id: "system:retire:default", sequence: 2 },
    ]);
    expect(
      database.raw
        .query(
          "SELECT next_sequence FROM billing_event_sequence_counters WHERE workspace_id = ? AND source = 'system'",
        )
        .get(WORKSPACE),
    ).toEqual({ next_sequence: 3 });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_admission_order WHERE source = 'system'")
        .get(),
    ).toEqual({ n: 1 });

    // The retry completed the SAME deletion: the tenant is stamped and its
    // commercial state is closed, none of the batch skipped.
    expect(
      database.raw.prepare("SELECT deleted_at FROM workspaces WHERE id = ?").get(WORKSPACE),
    ).toEqual({ deleted_at: new Date(NOW.getTime() + 3_600_000).toISOString() });
    expect(facts.subscription()).toMatchObject({ status: "expired" });
    expect(facts.subscription()).not.toEqual(before.subscription);
    expect(facts.lots()).toEqual([
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
    ]);
    // The non-billing half ran too: the member is gone and the invite revoked.
    expect(
      database.raw.query("SELECT user_id FROM workspace_members WHERE workspace_id = ?").all(WORKSPACE),
    ).toEqual([]);
    expect(
      database.raw.query("SELECT status FROM workspace_invites WHERE id = 'invite-a'").get(),
    ).toEqual({ status: "revoked" });
  });

  test("a retirement that keeps losing the allocation retires nothing", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    seedTenantPeople(database);
    const before = { subscription: facts.subscription(), lots: facts.lots() };

    // One more competing allocation than the bound, so a raised bound fails
    // this test instead of hanging on an unbounded retry. Every competing
    // allocation names one batch attempt, so the count is the retry budget the
    // refusal reports.
    let attempts = 0;
    const racing = raceBeforeBatch(
      database,
      () => {
        attempts += 1;
        // Every attempt's opening read is stale by the time its batch runs.
        database.raw
          .prepare(
            `INSERT INTO billing_event_sequence_counters (workspace_id, source, next_sequence)
             VALUES (?, 'system', 2)
             ON CONFLICT (workspace_id, source) DO UPDATE SET next_sequence = next_sequence + 1`,
          )
          .run(WORKSPACE);
      },
      4,
    );

    await expect(
      deleteWorkspace(racing, WORKSPACE, new Date(NOW.getTime() + 3_600_000).toISOString(), "saas"),
    ).rejects.toThrow(
      /lost 3 retirement allocation attempts, nothing was retired: billing allocation race/,
    );
    // Exactly the bound: a limit of one or two answers before the third losing
    // attempt, and a larger one lets a later attempt win.
    expect(attempts).toBe(3);

    // Exhausted retries left no partial deletion: no stamp, no closed
    // subscription, no expired lot, no receipt and no admission row.
    expect(
      database.raw.prepare("SELECT deleted_at FROM workspaces WHERE id = ?").get(WORKSPACE),
    ).toEqual({ deleted_at: null });
    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.lots()).toEqual(before.lots);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE source = 'system'").get(),
    ).toEqual({ n: 0 });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_admission_order WHERE source = 'system'")
        .get(),
    ).toEqual({ n: 0 });
    // The non-billing half was never touched either.
    expect(
      database.raw.query("SELECT user_id FROM workspace_members WHERE workspace_id = ?").all(WORKSPACE),
    ).toEqual([{ user_id: "u-member" }]);
    expect(
      database.raw.query("SELECT status FROM workspace_invites WHERE id = 'invite-a'").get(),
    ).toEqual({ status: "pending" });
  });

  test("the allocation sentinel has one classification", () => {
    expect(isBillingAllocationRace(new Error("D1_ERROR: billing allocation race"))).toBe(true);
    expect(
      isBillingAllocationRace(new Error("UNIQUE constraint failed: billing_events.sequence")),
    ).toBe(false);
    expect(isBillingAllocationRace("billing allocation race")).toBe(false);
  });

  test("a non-sentinel batch failure is not retried", async () => {
    const database = db();
    const failure = new Error("NOT NULL constraint failed: billing_events.sequence");
    let batches = 0;
    const failing: D1Like = {
      prepare: (query: string): D1StatementLike => database.prepare(query),
      async batch() {
        batches += 1;
        throw failure;
      },
    };

    await expect(
      deleteWorkspace(failing, WORKSPACE, new Date(NOW.getTime() + 3_600_000).toISOString(), "saas"),
    ).rejects.toBe(failure);
    // A storage fault is the caller's answer, not contention: one attempt only.
    expect(batches).toBe(1);
  });

  test("a local write that loses to retirement leaves no operator position", async () => {
    const database = db();
    const retiring = raceBeforeBatch(database, () =>
      deleteWorkspace(
        database,
        WORKSPACE,
        new Date(NOW.getTime() + 3_600_000).toISOString(),
        "saas",
      ),
    );

    await expect(
      applyOperatorPlanOverride(retiring, {
        workspaceId: WORKSPACE,
        planId: "pro",
        actorLogin: "Support-Bot",
        now: AT,
      }),
    ).rejects.toThrow(/retired/);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE source = 'operator'").get(),
    ).toEqual({ n: 0 });
    // The receipt guard rolled the allocation back with the batch.
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_event_sequence_counters WHERE source = 'operator'")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("a first delivery that loses to retirement leaves no snapshot and no frozen plan", async () => {
    const database = db();
    // The very first delivery is a future first period, so its catalog
    // authority would be created for the first time.
    const outcome = await applyOn(
      retireBeforeBatch(database),
      started({ periodStart: new Date(NOW.getTime() + 3 * 60_000).toISOString() }),
    );

    expect(outcome.kind).toBe("refused");
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_catalog_versions").get(),
    ).toEqual({ n: 0 });
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_deferred_events").get(),
    ).toEqual({ n: 0 });
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE source = 'gateway'").get(),
    ).toEqual({ n: 0 });
    // The failed delivery never froze the underlying plan row.
    expect(() =>
      database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run(),
    ).not.toThrow();
  });
});

describe("an accepted deferral keeps its admission pricing", () => {
  test("later quota publication cannot change the terms at activation", async () => {
    for (const activationDelayMs of [60_000, 15 * 60_000]) {
      const database = db();
      await applyOn(database, started());
      const initial = database.raw
        .query("SELECT id FROM billing_catalog_versions WHERE plan_id = 'pro' ORDER BY effective_from DESC LIMIT 1")
        .get() as { id: string };

      expect(
        await applyOn(
          database,
          started({
            sourceEventId: "evt-early",
            type: "subscription.renewed",
            sequence: 2,
            periodStart: PERIOD_END,
            periodEnd: NEXT_END,
          }),
        ),
      ).toEqual({ kind: "deferred", sequence: 2, dueAt: PERIOD_END });

      // The admission-resolved snapshot travels with the deferral.
      expect(
        database.raw.query("SELECT catalog_version_id FROM billing_deferred_events").get(),
      ).toEqual({ catalog_version_id: initial.id });

      // A different quota profile is published AFTER acknowledgement.
      database.raw
        .prepare(
          `INSERT INTO quota_profiles (
             id, version, effective_from, base_quick, base_standard, base_deep,
             rp_per_credit, byok_rate_bps, notes, created_at, created_by
           ) VALUES ('quota-after', 100, ?, 1, 2, 6, 10, 900, NULL, ?, 'test')`,
        )
        .run(PERIOD_END, AT);
      database.raw
        .prepare("INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-after', 'pro', 20000)")
        .run();

      expect(
        await applyDueBillingEvents(database, new Date(Date.parse(PERIOD_END) + activationDelayMs)),
      ).toEqual({ examined: 1, applied: 1, superseded: 0, stillDeferred: 0 });

      // Both timings price the accepted period under the same snapshot, and
      // activation never invents a new one.
      expect(
        database.raw
          .query("SELECT catalog_version_id, current_period_start FROM workspace_subscriptions WHERE workspace_id = ?")
          .get(WORKSPACE),
      ).toEqual({ catalog_version_id: initial.id, current_period_start: PERIOD_END });
      expect(
        database.raw
          .query("SELECT catalog_version_id, remaining_micros FROM billing_credit_lots WHERE id = ?")
          .get(`subscription:${WORKSPACE}:sub-1:${PERIOD_END}`),
      ).toEqual({ catalog_version_id: initial.id, remaining_micros: INCLUDED_MICROS });
      expect(
        database.raw
          .query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro' AND effective_from = ?")
          .get(PERIOD_END),
      ).toEqual({ n: 0 });
    }
  });
});

describe("a future first period does not block the near-current catalogue", () => {
  const authorityFrom = new Date(NOW.getTime() - 5 * 60_000).toISOString();

  /** A priced plan's first sale, deferred to a period three minutes out. */
  async function bootstrap(database: TestD1): Promise<string> {
    // Pro ships unpriced; price it before the first snapshot freezes the row.
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();
    const start = new Date(NOW.getTime() + 3 * 60_000).toISOString();
    expect(await applyOn(database, started({ periodStart: start }))).toMatchObject({
      kind: "deferred",
      dueAt: start,
    });
    return start;
  }

  test("a quote fixed before another tenant's future bootstrap still resolves", async () => {
    const database = db();
    const start = await bootstrap(database);

    // The in-flight quote fixed its instant a minute before the bootstrap's
    // write clock; the current authority covers the whole first-sale allowance.
    const quote = await ensureBillingCatalogSnapshot(
      database,
      "pro",
      new Date(NOW.getTime() - 60_000).toISOString(),
      NOW,
    );
    expect(quote).not.toBeNull();
    expect(quote?.effectiveFrom).toBe(authorityFrom);
    expect(quote?.rpPerCredit).toBe(20);

    // Both the current authority and the accepted future period are stored.
    for (const effectiveFrom of [authorityFrom, start]) {
      expect(
        database.raw
          .query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE plan_id = 'pro' AND effective_from = ?")
          .get(effectiveFrom),
        effectiveFrom,
      ).toEqual({ n: 1 });
    }
  });

  test("a first period that began within the allowance before the bootstrap is admitted", async () => {
    const database = db();
    await bootstrap(database);
    seedWorkspace(database, "ws-near");
    const start = new Date(NOW.getTime() - 60_000).toISOString();

    expect(
      await applyOn(
        database,
        started({
          workspaceId: "ws-near",
          sourceEventId: "evt-near",
          periodStart: start,
          periodEnd: PERIOD_END,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 1, type: "subscription.started" });
    expect(
      database.raw
        .query("SELECT current_period_start FROM workspace_subscriptions WHERE workspace_id = 'ws-near'")
        .get(),
    ).toEqual({ current_period_start: start });
  });

  test("a first period before the allowance is still a refused backfill", async () => {
    const database = db();
    await bootstrap(database);
    seedWorkspace(database, "ws-old");

    const outcome = await applyOn(
      database,
      started({
        workspaceId: "ws-old",
        sourceEventId: "evt-old",
        periodStart: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
      }),
    );

    expect(outcome.kind).toBe("refused");
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE workspace_id = 'ws-old'").get(),
    ).toEqual({ n: 0 });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM workspace_subscriptions WHERE workspace_id = 'ws-old'")
        .get(),
    ).toEqual({ n: 0 });
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_lots WHERE workspace_id = 'ws-old'").get(),
    ).toEqual({ n: 0 });
  });
});

describe("a retired workspace has no financial admission", () => {
  test("a live event cannot reactivate a retired workspace", async () => {
    const database = db();
    const facts = factsOf(database);
    await applyOn(database, started());
    const before = { subscription: facts.subscription(), inbox: facts.inbox() };
    database.raw.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = ?").run(NOW.toISOString(), WORKSPACE);

    const outcome = await applyOn(
      database,
      started({
        sourceEventId: "evt-late",
        type: "subscription.renewed",
        sequence: 2,
        periodStart: PERIOD_END,
        periodEnd: NEXT_END,
      }),
    );

    expect(outcome.kind).toBe("refused");
    expect(facts.subscription()).toEqual(before.subscription);
    expect(facts.inbox()).toEqual(before.inbox);
  });
});

describe("a same-key catalog race keeps the grant aligned with the stored terms", () => {
  test("a concurrent winner aborts the delivery and the retry uses its stored row", async () => {
    const database = db();
    const facts = factsOf(database);
    const boundary = PERIOD_END;
    await applyOn(database, started());
    // This delivery will plan P1 while the boundary is still governed by it.
    seedQuotaProfile(
      database,
      "quota-p1",
      101,
      new Date(Date.parse(boundary) - 2_000).toISOString(),
      15,
    );
    const renewal = started({
      sourceEventId: "evt-renew",
      type: "subscription.renewed",
      sequence: 2,
      periodStart: boundary,
      periodEnd: NEXT_END,
    });
    const at = new Date(Date.parse(boundary) + 60_000);

    let injected = false;
    const racing = new Proxy(database, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1StatementLike[]) => {
            if (!injected) {
              injected = true;
              // P2 is published after this delivery planned under P1, and a
              // different tenant materializes the same key under P2 first.
              seedQuotaProfile(
                database,
                "quota-p2",
                102,
                new Date(Date.parse(boundary) - 1_000).toISOString(),
                10,
              );
              seedWorkspace(database, "ws-b");
              expect(
                await applyOn(
                  database,
                  started({
                    workspaceId: "ws-b",
                    sourceEventId: "evt-b",
                    periodStart: boundary,
                    periodEnd: NEXT_END,
                  }),
                  { now: at },
                ),
              ).toEqual({ kind: "applied", sequence: 1, type: "subscription.started" });
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as TestD1;

    // The silent insert conflict aborts the batch instead of granting P1 under
    // the P2 row, so the delivery writes nothing.
    await expect(applyOn(racing, renewal, { now: at })).rejects.toThrow();
    expect(
      database.raw
        .prepare(
          "SELECT COUNT(*) AS count FROM billing_catalog_versions WHERE effective_from = 'preview-stale-guard'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(facts.inbox()).toEqual([{ source_event_id: "evt-1", sequence: 1, outcome: "applied" }]);
    expect(facts.subscription()).toMatchObject({ current_period_start: AT });

    // The retry reads the stored winner and grants exactly its allowance.
    expect(await applyOn(database, renewal, { now: at })).toEqual({
      kind: "applied",
      sequence: 2,
      type: "subscription.renewed",
    });

    const stored = database.raw
      .query("SELECT rp_per_credit, included_credit_micros FROM billing_catalog_versions WHERE id = ?")
      .get(`pro:${boundary}`) as { rp_per_credit: number; included_credit_micros: number };
    expect(stored).toEqual({ rp_per_credit: 10, included_credit_micros: 2_000_000_000 });
    expect(
      database.raw
        .query("SELECT catalog_version_id FROM workspace_subscriptions WHERE workspace_id = ?")
        .get(WORKSPACE),
    ).toEqual({ catalog_version_id: `pro:${boundary}` });
    expect(
      database.raw
        .query("SELECT remaining_micros, catalog_version_id FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:${WORKSPACE}:sub-1:${boundary}`),
    ).toEqual({ remaining_micros: stored.included_credit_micros, catalog_version_id: `pro:${boundary}` });
    expect(
      database.raw
        .query("SELECT amount_micros FROM billing_credit_entries WHERE id = ?")
        .get(`grant:subscription:${WORKSPACE}:sub-1:${boundary}`),
    ).toEqual({ amount_micros: stored.included_credit_micros });
    // The losing P1 allowance never reaches any tenant.
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_entries WHERE amount_micros = ?").get(1_333_333_333),
    ).toEqual({ n: 0 });
  });

  test("a conflicting stored row with a non-derived id still aborts the delivery", async () => {
    const database = db();
    const boundary = PERIOD_END;
    await applyOn(database, started());
    seedQuotaProfile(
      database,
      "quota-p1",
      101,
      new Date(Date.parse(boundary) - 2_000).toISOString(),
      15,
    );
    const renewal = started({
      sourceEventId: "evt-renew",
      type: "subscription.renewed",
      sequence: 2,
      periodStart: boundary,
      periodEnd: NEXT_END,
    });
    const at = new Date(Date.parse(boundary) + 60_000);
    let injected = false;
    const racing = new Proxy(database, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1StatementLike[]) => {
            if (!injected) {
              injected = true;
              // Another writer stored the boundary under different terms with
              // an explicit id that is not the derived `${planId}:${instant}`.
              target.raw
                .prepare(
                  `INSERT INTO billing_catalog_versions (
                     id, plan_id, effective_from, price_cents, included_members,
                     apps_per_workspace, shared_bot_allowed, included_credit_micros,
                     credits_unlimited, rp_per_credit, byok_rate_bps, created_at
                   ) VALUES ('legacy-plan-row', 'pro', ?, 1900, 5, NULL, 1, 1000000000, 0, 99, 0, ?)`,
                )
                .run(boundary, new Date(at.getTime()).toISOString());
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as TestD1;

    await expect(applyOn(racing, renewal, { now: at })).rejects.toThrow();
    expect(
      database.raw
        .prepare(
          "SELECT COUNT(*) AS count FROM billing_catalog_versions WHERE effective_from = 'preview-stale-guard'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(
      database.raw
        .prepare("SELECT id FROM billing_catalog_versions WHERE plan_id = 'pro' AND effective_from = ?")
        .get(boundary),
    ).toEqual({ id: "legacy-plan-row" });
  });
});

describe("bootstrap authority keeps each quota segment's real terms", () => {
  test("a late start inside the covered interval keeps its own terms and an older one is refused", async () => {
    const database = db();
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();
    const futureStart = new Date(NOW.getTime() + 4 * 60_000).toISOString();
    const p1From = new Date(NOW.getTime() - 3 * 60_000).toISOString();
    const p2From = new Date(NOW.getTime() - 60_000).toISOString();
    seedQuotaProfile(database, "quota-p1", 101, p1From, 15);
    seedQuotaProfile(database, "quota-p2", 102, p2From, 10);

    // A future first sale publishes the bounded authority across the allowance.
    expect(
      await applyOn(database, started({ periodStart: futureStart, periodEnd: PERIOD_END })),
    ).toMatchObject({ kind: "deferred", dueAt: futureStart });

    // A near-current quote at an instant inside the earlier segment keeps P1.
    const earlier = new Date(NOW.getTime() - 2 * 60_000).toISOString();
    const near = await ensureBillingCatalogSnapshot(database, "pro", earlier, NOW);
    expect(near?.rpPerCredit).toBe(15);

    // A start stamped in that interval but delivered twelve minutes late
    // resolves its own segment instead of the bootstrap-time P2 terms.
    seedWorkspace(database, "ws-late");
    expect(
      await applyOn(
        database,
        started({
          workspaceId: "ws-late",
          sourceEventId: "evt-late",
          periodStart: earlier,
          periodEnd: PERIOD_END,
        }),
        { now: new Date(NOW.getTime() + 10 * 60_000) },
      ),
    ).toEqual({ kind: "applied", sequence: 1, type: "subscription.started" });
    expect(
      database.raw
        .query("SELECT remaining_micros, catalog_version_id FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:ws-late:sub-1:${earlier}`),
    ).toEqual({ remaining_micros: 1_333_333_333, catalog_version_id: `pro:${p1From}` });
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_credit_lots WHERE workspace_id = 'ws-late' AND remaining_micros = ?")
        .get(2_000_000_000),
    ).toEqual({ n: 0 });

    // A start before the authority floor has no coverage and is refused.
    seedWorkspace(database, "ws-before");
    const before = new Date(NOW.getTime() - 6 * 60_000).toISOString();
    expect(
      (
        await applyOn(
          database,
          started({
            workspaceId: "ws-before",
            sourceEventId: "evt-before",
            periodStart: before,
            periodEnd: PERIOD_END,
          }),
          { now: new Date(NOW.getTime() + 10 * 60_000) },
        )
      ).kind,
    ).toBe("refused");
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE workspace_id = 'ws-before'").get(),
    ).toEqual({ n: 0 });
  });

  test("a scheduled change before the deferred period covers a late start", async () => {
    const database = db();
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();
    const futureStart = new Date(NOW.getTime() + 4 * 60_000).toISOString();
    const changeAt = new Date(NOW.getTime() + 60_000).toISOString();
    seedQuotaProfile(database, "quota-midnight", 103, changeAt, 10);

    expect(
      await applyOn(database, started({ periodStart: futureStart, periodEnd: PERIOD_END })),
    ).toMatchObject({ kind: "deferred", dueAt: futureStart });
    // The scheduled boundary between bootstrap and the period is materialized.
    expect(
      database.raw
        .query("SELECT COUNT(*) AS n FROM billing_catalog_versions WHERE id = ?")
        .get(`pro:${changeAt}`),
    ).toEqual({ n: 1 });

    // A start exactly at that boundary, delivered seven minutes later, keeps
    // the midnight terms instead of the pre-change row.
    seedWorkspace(database, "ws-mid");
    const deliveredAt = new Date(Date.parse(changeAt) + 7 * 60_000);
    expect(
      await applyOn(
        database,
        started({
          workspaceId: "ws-mid",
          sourceEventId: "evt-mid",
          periodStart: changeAt,
          periodEnd: PERIOD_END,
        }),
        { now: deliveredAt },
      ),
    ).toEqual({ kind: "applied", sequence: 1, type: "subscription.started" });
    expect(
      database.raw
        .query("SELECT remaining_micros, catalog_version_id FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:ws-mid:sub-1:${changeAt}`),
    ).toEqual({ remaining_micros: 2_000_000_000, catalog_version_id: `pro:${changeAt}` });

    // The authority floor is unchanged: an older start still fails closed.
    seedWorkspace(database, "ws-pre");
    const pre = new Date(NOW.getTime() - 6 * 60_000).toISOString();
    expect(
      (
        await applyOn(
          database,
          started({
            workspaceId: "ws-pre",
            sourceEventId: "evt-pre",
            periodStart: pre,
            periodEnd: PERIOD_END,
          }),
          { now: deliveredAt },
        )
      ).kind,
    ).toBe("refused");
  });

  test("an unreadable scheduled segment refuses the bootstrap without writing authority", async () => {
    const database = db();
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2900 WHERE id = 'pro'").run();
    const futureStart = new Date(NOW.getTime() + 4 * 60_000).toISOString();
    const changeAt = new Date(NOW.getTime() + 60_000).toISOString();
    // The profile is scheduled but publishes no Pro ceiling, so its segment
    // cannot be built.
    database.raw
      .prepare(
        `INSERT INTO quota_profiles (
           id, version, effective_from, base_quick, base_standard, base_deep,
           rp_per_credit, byok_rate_bps, notes, created_at, created_by
         ) VALUES ('quota-broken', 104, ?, 1, 2, 6, 10, 500, NULL, ?, 'test')`,
      )
      .run(changeAt, AT);
    const bootstrap = started({ periodStart: futureStart, periodEnd: PERIOD_END });

    expect((await applyOn(database, bootstrap)).kind).toBe("refused");
    // Nothing was published, frozen or recorded.
    for (const table of ["billing_catalog_versions", "billing_deferred_events"]) {
      expect(database.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE source = 'gateway'").get(),
    ).toEqual({ n: 0 });
    // The failed bootstrap did not freeze the plan row.
    expect(() =>
      database.raw.prepare("UPDATE plans SET monthly_price_cents = 3000 WHERE id = 'pro'").run(),
    ).not.toThrow();

    // Publishing the missing ceiling makes the same delivery admissible.
    database.raw
      .prepare("INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES ('quota-broken', 'pro', 20000)")
      .run();
    expect(await applyOn(database, bootstrap)).toMatchObject({ kind: "deferred", dueAt: futureStart });
    expect(
      database.raw
        .query("SELECT rp_per_credit FROM billing_catalog_versions WHERE id = ?")
        .get(`pro:${changeAt}`),
    ).toEqual({ rp_per_credit: 10 });
  });
});

describe("an exact stored catalog key is authoritative on retry", () => {
  test("the earlier winner prices a later-profile retry without waiting for history", async () => {
    const database = db();
    const boundary = PERIOD_END;
    const at = new Date(Date.parse(boundary) + 60_000);
    await applyOn(database, started());
    seedQuotaProfile(database, "quota-p1", 101, new Date(Date.parse(boundary) - 2_000).toISOString(), 15);

    const aEvent = started({
      sourceEventId: "evt-a",
      type: "subscription.renewed",
      sequence: 2,
      periodStart: boundary,
      periodEnd: NEXT_END,
    });
    /**
     * Prepare a delivery without committing: the batch is captured and the
     * apply rejects, so the statements can be committed in a chosen order.
     */
    const prepare = async (event: Record<string, unknown>): Promise<D1StatementLike[]> => {
      const captured: D1StatementLike[] = [];
      const proxy = new Proxy(database, {
        get(target, prop) {
          if (prop === "batch") {
            return async (statements: D1StatementLike[]) => {
              captured.push(...statements);
              throw new Error("captured");
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as TestD1;
      await expect(applyOn(proxy, event, { now: at })).rejects.toThrow("captured");
      return captured;
    };

    const preparedA = await prepare(aEvent);
    // P2 is published after A prepared under P1.
    seedQuotaProfile(database, "quota-p2", 102, new Date(Date.parse(boundary) - 1_000).toISOString(), 10);
    seedWorkspace(database, "ws-b");
    const bEvent = started({
      workspaceId: "ws-b",
      sourceEventId: "evt-b",
      periodStart: boundary,
      periodEnd: NEXT_END,
    });
    const preparedB = await prepare(bEvent);

    // A commits first, so the exact key belongs to P1.
    await database.batch(preparedA);
    // B's prepared P2 row conflicts, and the fence aborts its batch whole.
    await expect(database.batch(preparedB)).rejects.toThrow();
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_events WHERE workspace_id = 'ws-b'").get(),
    ).toEqual({ n: 0 });

    const stored = database.raw
      .query("SELECT rp_per_credit, included_credit_micros FROM billing_catalog_versions WHERE id = ?")
      .get(`pro:${boundary}`) as { rp_per_credit: number; included_credit_micros: number };
    expect(stored).toEqual({ rp_per_credit: 15, included_credit_micros: 1_333_333_333 });

    // The immediate retry uses the exact stored key even though P2 is live.
    expect(await applyOn(database, bEvent, { now: at })).toEqual({
      kind: "applied",
      sequence: 1,
      type: "subscription.started",
    });
    expect(
      database.raw
        .query("SELECT remaining_micros, catalog_version_id FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:ws-b:sub-1:${boundary}`),
    ).toEqual({ remaining_micros: stored.included_credit_micros, catalog_version_id: `pro:${boundary}` });

    // P2 materializes at a different instant, not under the frozen key.
    const later = new Date(Date.parse(boundary) + 1_000).toISOString();
    expect(
      await applyOn(
        database,
        started({
          workspaceId: "ws-b",
          sourceEventId: "evt-b2",
          sequence: 2,
          periodStart: later,
          periodEnd: NEXT_END,
        }),
        { now: new Date(Date.parse(later) + 60_000) },
      ),
    ).toEqual({ kind: "applied", sequence: 2, type: "subscription.started" });
    expect(
      database.raw
        .query("SELECT rp_per_credit, included_credit_micros FROM billing_catalog_versions WHERE id = ?")
        .get(`pro:${later}`),
    ).toEqual({ rp_per_credit: 10, included_credit_micros: 2_000_000_000 });
    expect(
      database.raw
        .query("SELECT remaining_micros FROM billing_credit_lots WHERE id = ?")
        .get(`subscription:ws-b:sub-1:${later}`),
    ).toEqual({ remaining_micros: 2_000_000_000 });
  });
});

describe("a full refund of a period that has not started is an accepted fact", () => {
  /** The future period C: announced early, therefore deferred. */
  const C_REFUND = {
    sourceEventId: "evt-refund-c",
    sequence: 3,
    periodStart: PERIOD_END,
    refundId: "refund-c",
    cumulativeAmountCents: 2000,
  };

  async function deferredFuturePeriod(): Promise<{
    database: TestD1;
    facts: ReturnType<typeof factsOf>;
    before: Awaited<ReturnType<typeof liveBalance>>;
  }> {
    const database = db();
    const facts = factsOf(database);
    // A paid period, so the refund below names a real price.
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-early",
          type: "subscription.renewed",
          sequence: 2,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 2, dueAt: PERIOD_END });
    return { database, facts, before: await liveBalance(database) };
  }

  /** A second, still-open deferral of the future period C. */
  function seedOpenSibling(database: TestD1, sequence = 5): void {
    database.raw
      .prepare(
        `INSERT INTO billing_events (
           source, source_event_id, workspace_id, sequence, version, type, occurred_at,
           effective_at, payload, payload_hash, outcome, received_at
         ) VALUES ('gateway', 'evt-early-sibling', ?, ?, 2, 'subscription.renewed', ?, ?, ?, 'hash-early-sibling', 'deferred', ?)`,
      )
      .run(
        WORKSPACE,
        sequence,
        AT,
        PERIOD_END,
        JSON.stringify({
          subscriptionRef: "sub-1",
          planId: "pro",
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
        AT,
      );
    database.raw
      .prepare(
        `INSERT INTO billing_deferred_events (source, source_event_id, workspace_id, due_at)
         VALUES ('gateway', 'evt-early-sibling', ?, ?)`,
      )
      .run(WORKSPACE, PERIOD_END);
  }

  const periodRefunds = (facts: ReturnType<typeof factsOf>): number =>
    facts.count("SELECT COUNT(*) AS n FROM billing_period_refunds");

  test("the refund applies, closes the deferral and leaves the live period alone", async () => {
    const { database, facts, before } = await deferredFuturePeriod();
    const liveBefore = facts.subscription();

    expect(await applyOn(database, refund(C_REFUND))).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });

    // One ledger row, and the given-back period can no longer activate.
    expect(periodRefunds(facts)).toBe(1);
    expect(
      database.raw
        .query<{ due_at: string; superseded_at: string | null }, []>(
          "SELECT due_at, superseded_at FROM billing_deferred_events",
        )
        .get(),
    ).toEqual({ due_at: PERIOD_END, superseded_at: AT });

    // The current period, its allowance and its refunded cents did not move.
    expect(facts.subscription()).toEqual(liveBefore);
    expect(facts.subscription()).toMatchObject({ status: "active", refunded_cents: 0 });
    expect(await liveBalance(database)).toEqual(before);
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);

    // Both sweeps find nothing: the only deferral is closed.
    for (const at of [PERIOD_END, NEXT_END]) {
      expect(await applyDueBillingEvents(database, new Date(at))).toEqual({
        examined: 0,
        applied: 0,
        superseded: 0,
        stillDeferred: 0,
      });
    }
    expect(facts.subscription()).toEqual(liveBefore);
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(await liveBalance(database)).toEqual(before);
  });

  test("the exact replay is a duplicate and a strictly lower cumulative replay is stale", async () => {
    const { database, facts } = await deferredFuturePeriod();
    const stored = await applyOn(database, refund(C_REFUND));
    expect(stored).toEqual({ kind: "applied", sequence: 3, type: "subscription.refunded" });
    expect(periodRefunds(facts)).toBe(1);

    // I4: the exact replay is a receipt read. The projection's write clock and
    // the subscription's refund facts do not move, and no effect runs.
    const projectedAt = database.raw
      .prepare("SELECT updated_at FROM workspace_billing_projection WHERE workspace_id = ?")
      .get(WORKSPACE);
    const subscriptionBefore = facts.subscription();
    expect(await applyOn(database, refund(C_REFUND), { now: new Date(NEXT_END) })).toEqual({
      kind: "duplicate",
      sequence: 3,
    });
    expect(
      database.raw
        .prepare("SELECT updated_at FROM workspace_billing_projection WHERE workspace_id = ?")
        .get(WORKSPACE),
    ).toEqual(projectedAt);
    expect(facts.subscription()).toMatchObject({
      status: subscriptionBefore!.status,
      refunded_cents: subscriptionBefore!.refunded_cents,
      current_period_start: subscriptionBefore!.current_period_start,
      subscription_ref: subscriptionBefore!.subscription_ref,
    });
    expect(facts.subscription()?.refunded_cents).toBe(0);
    expect(periodRefunds(facts)).toBe(1);

    // I5: a SECOND valid inbox identity in the same workspace/reference/period
    // carrying the same business refund id and a strictly LOWER cumulative. It
    // is a new delivery (no primary-key collision) that the four-column business
    // identity already recorded, so the row set must not grow.
    expect(
      await applyOn(
        database,
        refund({
          ...C_REFUND,
          sourceEventId: "evt-refund-c-lower",
          sequence: 4,
          amountCents: 1000,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });
    expect(periodRefunds(facts)).toBe(1);
    expect(
      database.raw
        .query<{ source_event_id: string; refund_id: string; cumulative_amount_cents: number; period_start: string }, []>(
          `SELECT source_event_id, refund_id, cumulative_amount_cents, period_start
             FROM billing_period_refunds`,
        )
        .all(),
    ).toEqual([
      {
        source_event_id: "evt-refund-c",
        refund_id: "refund-c",
        cumulative_amount_cents: 2000,
        period_start: PERIOD_END,
      },
    ]);
  });

  test("the four-column business identity, not the inbox key, is what refuses a second row", async () => {
    const { database, facts } = await deferredFuturePeriod();
    await applyOn(database, refund(C_REFUND));

    // Two deliveries of the same business refund of the same period under
    // different transport identities: the unique identity is what makes the
    // second insert inert, and the branch's cumulative check is what answers
    // it without a write.
    const second = refund({
      ...C_REFUND,
      sourceEventId: "evt-refund-c-other-transport",
      sequence: 4,
    });
    expect(await applyOn(database, second)).toEqual({ kind: "ignored_stale", sequence: 4 });

    expect(periodRefunds(facts)).toBe(1);
    expect(
      database.raw
        .query<{ source_event_id: string; refund_id: string; cumulative_amount_cents: number }, []>(
          "SELECT source_event_id, refund_id, cumulative_amount_cents FROM billing_period_refunds",
        )
        .all(),
    ).toEqual([{ source_event_id: "evt-refund-c", refund_id: "refund-c", cumulative_amount_cents: 2000 }]);
  });

  test("a same-period re-announcement cannot regrant a refunded period", async () => {
    const { database, facts, before } = await deferredFuturePeriod();
    await applyOn(database, refund(C_REFUND));

    // The period is now due: without the fence this would become a live sale.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-reannounce",
          type: "subscription.renewed",
          sequence: 4,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
        { now: new Date(PERIOD_END) },
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });

    expect(facts.subscription()?.current_period_start).toBe(AT);
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(await liveBalance(database)).toEqual(before);
  });

  test("activation that wins the race makes the refund retry as a live refund", async () => {
    const { database, facts } = await deferredFuturePeriod();

    // The due scan commits the activation between the refund's reads and its
    // batch, so the deferral-fence proves the prepared branch wrong.
    const racing = raceBeforeBatch(database, () => applyDueBillingEvents(database, new Date(PERIOD_END)));
    expect(await applyOn(racing, refund(C_REFUND))).toEqual({
      kind: "applied",
      sequence: 3,
      type: "subscription.refunded",
    });

    // The retry took the ordinary live-refund branch: C is live and refunded,
    // with no period-refund ledger row.
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      status: "refunded",
      refunded_cents: 2000,
    });
    expect(periodRefunds(facts)).toBe(0);
    expect(facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)?.remaining_micros).toBe(0);
    expect((await liveBalance(database)).balanceMicros).toBe(0);
  });

  test("a refund that wins the race leaves the due sweep nothing to activate", async () => {
    const { database, facts, before } = await deferredFuturePeriod();

    // The scan selects the deferral, then the refund commits (closing it) before
    // the activation batch. The aborted activation writes nothing either way.
    const racing = raceBeforeBatch(database, () => applyOn(database, refund(C_REFUND)));
    expect(await applyDueBillingEvents(racing, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 0,
      stillDeferred: 0,
    });

    expect(facts.subscription()).toMatchObject({ current_period_start: AT, status: "active" });
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(await liveBalance(database)).toEqual(before);
    expect(periodRefunds(facts)).toBe(1);
  });

  test("the activation fence refuses a refunded period even while its deferral is open", async () => {
    const { database, facts, before } = await deferredFuturePeriod();

    // The ledger row is the terminal fact; the deferral marker is not what the
    // fence relies on, so an open row cannot activate a given-back period.
    database.raw
      .prepare(
        `INSERT INTO billing_period_refunds (
           source, source_event_id, workspace_id, subscription_ref, period_start,
           refund_id, kind, cumulative_amount_cents, received_at
         ) VALUES ('gateway', 'evt-early', ?, 'sub-1', ?, 'refund-raw', 'full', 2000, ?)`,
      )
      .run(WORKSPACE, PERIOD_END, AT);

    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(
      database.raw
        .query<{ superseded_at: string | null }, []>(
          "SELECT superseded_at FROM billing_deferred_events",
        )
        .get(),
    ).toEqual({ superseded_at: PERIOD_END });

    expect(facts.subscription()).toMatchObject({ current_period_start: AT, status: "active" });
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(await liveBalance(database)).toEqual(before);
  });

  test("a refund committed during a due re-announcement aborts its grant", async () => {
    const { database, facts, before } = await deferredFuturePeriod();

    // The re-announcement is prepared against the still-open deferral; the
    // refund commits before its batch, so the write-clock fence fires.
    const racing = raceBeforeBatch(database, () => applyOn(database, refund(C_REFUND)));
    expect(
      await applyOn(
        racing,
        started({
          sourceEventId: "evt-reannounce",
          type: "subscription.renewed",
          sequence: 4,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
        { now: new Date(PERIOD_END) },
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });

    expect(facts.inbox().find((row) => row.source_event_id === "evt-reannounce")?.outcome).toBe("ignored_stale");
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(await liveBalance(database)).toEqual(before);
  });

  test("a sibling deferral keeping the period open does not divert the refund from the live branch", async () => {
    const { database, facts } = await deferredFuturePeriod();
    // Activation applies the period, so C is live.
    await applyDueBillingEvents(database, new Date(PERIOD_END));
    expect(facts.subscription()).toMatchObject({ current_period_start: PERIOD_END, status: "active" });

    // A second, still-open deferral of the SAME period — the sibling the C1
    // scenario leaves behind when it is not the row activation applied.
    seedOpenSibling(database);

    const liveLot = `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`;

    // The open sibling must not be read as "this period is still only a
    // promise": the refund is the ordinary refund of what the tenant holds.
    expect(await applyOn(database, refund({ ...C_REFUND, sequence: 6 }), { now: new Date(PERIOD_END) })).toEqual({
      kind: "applied",
      sequence: 6,
      type: "subscription.refunded",
    });

    expect(periodRefunds(facts)).toBe(0);
    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect(facts.lots().find((lot) => lot.id === liveLot)?.remaining_micros).toBe(0);
    expect((await liveBalance(database)).balanceMicros).toBe(0);

    // The sibling is superseded by the refund it now names, not left retrying.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({ status: "refunded" });
  });

  test("a fence lost to activation retries into the live refund and expires the lot", async () => {
    const { database, facts } = await deferredFuturePeriod();
    const liveLot = `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`;

    // Activation commits before the refund's batch AND a second admission of
    // the same period is still open afterwards, so "a deferral is open" alone
    // would let the stale branch commit against a period the tenant now holds.
    const racing = raceBeforeBatch(database, async () => {
      await applyDueBillingEvents(database, new Date(PERIOD_END));
      seedOpenSibling(database, 9);
    });

    expect(
      await applyOn(racing, refund({ ...C_REFUND, sequence: 10 }), { now: new Date(PERIOD_END) }),
    ).toEqual({ kind: "applied", sequence: 10, type: "subscription.refunded" });

    // Retried as the live refund: terminal status, the full cumulative, C's lot
    // expired — not a recorded future fact.
    expect(periodRefunds(facts)).toBe(0);
    expect(facts.subscription()).toMatchObject({
      current_period_start: PERIOD_END,
      status: "refunded",
      refunded_cents: 2000,
    });
    expect(facts.lots().find((lot) => lot.id === liveLot)?.remaining_micros).toBe(0);
    expect(facts.entries().filter((entry) => entry.kind === "expire").length).toBeGreaterThan(0);
    expect((await liveBalance(database)).balanceMicros).toBe(0);

    // The stale sibling cannot revive the refunded period either.
    expect(await applyDueBillingEvents(database, new Date(PERIOD_END))).toEqual({
      examined: 1,
      applied: 0,
      superseded: 1,
      stillDeferred: 0,
    });
    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect(facts.lots().find((lot) => lot.id === liveLot)?.remaining_micros).toBe(0);
  });

  test("a full refund of C does not supersede the deferral of D", async () => {
    const { database, facts } = await deferredFuturePeriod();
    // A second future period D, announced and deferred too.
    expect(
      await applyOn(
        database,
        started({
          sourceEventId: "evt-early-d",
          type: "subscription.renewed",
          sequence: 3,
          periodStart: NEXT_END,
          periodEnd: "2027-03-05T00:00:00.000Z",
        }),
      ),
    ).toEqual({ kind: "deferred", sequence: 3, dueAt: NEXT_END });

    // Refund C only.
    expect(await applyOn(database, refund({ ...C_REFUND, sequence: 4 }))).toEqual({
      kind: "applied",
      sequence: 4,
      type: "subscription.refunded",
    });
    expect(
      database.raw
        .query<{ source_event_id: string; superseded_at: string | null }, []>(
          "SELECT source_event_id, superseded_at FROM billing_deferred_events ORDER BY source_event_id",
        )
        .all(),
    ).toEqual([
      { source_event_id: "evt-early", superseded_at: AT },
      { source_event_id: "evt-early-d", superseded_at: null },
    ]);

    // D still activates on its own due instant; C never does.
    expect(await applyDueBillingEvents(database, new Date(NEXT_END))).toEqual({
      examined: 1,
      applied: 1,
      superseded: 0,
      stillDeferred: 0,
    });
    expect(facts.subscription()?.current_period_start).toBe(NEXT_END);
    expect(facts.lots().some((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${PERIOD_END}`)).toBe(false);
    expect(
      facts.lots().find((lot) => lot.id === `subscription:${WORKSPACE}:sub-1:${NEXT_END}`)?.remaining_micros,
    ).toBe(INCLUDED_MICROS);
  });

  test("a refund committed before a future announcement's batch leaves no open deferral", async () => {
    const { database, facts, before } = await deferredFuturePeriod();
    // I3: the announcement is prepared while nothing records the period as
    // refunded; the refund commits before its batch. The write-clock fence fires
    // even though the period is still in the future.
    const racing = raceBeforeBatch(database, () => applyOn(database, refund(C_REFUND)));

    expect(
      await applyOn(
        racing,
        started({
          sourceEventId: "evt-late-announce",
          type: "subscription.renewed",
          sequence: 4,
          periodStart: PERIOD_END,
          periodEnd: NEXT_END,
        }),
        { now: new Date(Date.parse(AT) + 60_000) },
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });

    // The announcement is recorded as stale evidence and schedules nothing.
    expect(facts.inbox().find((row) => row.source_event_id === "evt-late-announce")?.outcome).toBe(
      "ignored_stale",
    );
    expect(
      database.raw
        .query<{ source_event_id: string }, []>("SELECT source_event_id FROM billing_deferred_events")
        .all(),
    ).toEqual([{ source_event_id: "evt-early" }]);
    expect(facts.subscription()?.current_period_start).toBe(AT);
    expect(await liveBalance(database)).toEqual(before);
  });

  test("a full refund with no matching deferral keeps the live-period behavior", async () => {
    const database = db();
    const facts = factsOf(database);
    database.raw.prepare("UPDATE plans SET monthly_price_cents = 2000 WHERE id = 'pro'").run();
    await applyOn(database, started());

    expect(await applyOn(database, refund({ sequence: 2 }))).toEqual({
      kind: "applied",
      sequence: 2,
      type: "subscription.refunded",
    });
    expect(facts.subscription()).toMatchObject({ status: "refunded", refunded_cents: 2000 });
    expect(periodRefunds(facts)).toBe(0);
  });
});

describe("concurrent and reordered deliveries stay idempotent", () => {
  test("a forced identical interleave answers duplicate to the loser with one inbox, lot and admission row", async () => {
    const database = db();
    const facts = factsOf(database);
    let winner: BillingEventOutcome | undefined;
    const racing = raceBeforeBatch(database, async () => {
      winner = await applyOn(database, started());
    });

    expect(await applyOn(racing, started())).toEqual({ kind: "duplicate", sequence: 1 });
    expect(winner).toEqual({ kind: "applied", sequence: 1, type: "subscription.started" });
    expect(facts.inbox()).toEqual([{ source_event_id: "evt-1", sequence: 1, outcome: "applied" }]);
    expect(facts.lots()).toEqual([
      { id: `subscription:${WORKSPACE}:sub-1:${AT}`, source: "subscription", remaining_micros: INCLUDED_MICROS },
    ]);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_credit_entries")).toBe(1);
    expect(facts.count("SELECT COUNT(*) AS n FROM billing_event_admission_order")).toBe(1);
  });

  test("a reordered stream replayed end to end keeps one row per event and one grant", async () => {
    const database = db();
    const facts = factsOf(database);
    const newest = started({ sequence: 5, subscriptionRef: "sub-new", periodEnd: NEXT_END });
    const stale = started({ sourceEventId: "evt-old", sequence: 3, subscriptionRef: "sub-old" });

    expect(await applyOn(database, newest)).toEqual({
      kind: "applied",
      sequence: 5,
      type: "subscription.started",
    });
    expect(await applyOn(database, stale)).toEqual({ kind: "ignored_stale", sequence: 3 });
    expect(await applyOn(database, stale)).toEqual({ kind: "duplicate", sequence: 3 });
    expect(await applyOn(database, newest)).toEqual({ kind: "duplicate", sequence: 5 });
    expect(
      await applyOn(
        database,
        started({ sourceEventId: "evt-6", sequence: 6, subscriptionRef: "sub-new", periodEnd: NEXT_END }),
        { now: new Date(PERIOD_END) },
      ),
    ).toEqual({ kind: "applied", sequence: 6, type: "subscription.started" });

    expect(facts.inbox()).toEqual([
      { source_event_id: "evt-old", sequence: 3, outcome: "ignored_stale" },
      { source_event_id: "evt-1", sequence: 5, outcome: "applied" },
      { source_event_id: "evt-6", sequence: 6, outcome: "applied" },
    ]);
    expect(facts.lots()).toEqual([
      {
        id: `subscription:${WORKSPACE}:sub-new:${AT}`,
        source: "subscription",
        remaining_micros: INCLUDED_MICROS,
      },
    ]);
    expect(facts.entries()).toEqual([
      {
        id: `grant:subscription:${WORKSPACE}:sub-new:${AT}`,
        lot_id: `subscription:${WORKSPACE}:sub-new:${AT}`,
        kind: "grant",
        amount_micros: INCLUDED_MICROS,
      },
    ]);
    expect(await liveBalance(database)).toEqual({
      balanceMicros: INCLUDED_MICROS,
      includedRemainingMicros: INCLUDED_MICROS,
    });
  });
});

function seedTopupVersion(
  database: TestD1,
  input: {
    packId?: string;
    effectiveFrom?: string;
    priceCents?: number | null;
    creditMicros?: number;
    maxQuantity?: number;
  } = {},
): string {
  const packId = input.packId ?? "topup_100";
  const effectiveFrom = input.effectiveFrom ?? AT;
  const id = `${packId}:${effectiveFrom}`;
  database.raw
    .prepare(
      `INSERT INTO billing_topup_catalog_versions (
         id, pack_id, effective_from, price_cents, credit_micros, max_quantity, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      packId,
      effectiveFrom,
      input.priceCents === undefined ? 1000 : input.priceCents,
      input.creditMicros ?? 100_000_000,
      input.maxQuantity ?? 10,
      effectiveFrom,
    );
  return id;
}

function topupPurchase(
  overrides: {
    sourceEventId?: string;
    sequence?: number;
    workspaceId?: string;
    purchaseRef?: string;
    packId?: string;
    packVersionId?: string;
    quantity?: number;
    amountCents?: number;
    effectiveAt?: string;
  } = {},
): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? "evt-topup-1",
    workspaceId: overrides.workspaceId ?? WORKSPACE,
    sequence: overrides.sequence ?? 1,
    type: "credit.top_up_purchased",
    occurredAt: overrides.effectiveAt ?? AT,
    effectiveAt: overrides.effectiveAt ?? AT,
    payload: {
      purchaseRef: overrides.purchaseRef ?? "buy-1",
      packId: overrides.packId ?? "topup_100",
      packVersionId: overrides.packVersionId ?? `topup_100:${AT}`,
      quantity: overrides.quantity ?? 1,
      amountCents: overrides.amountCents ?? 1000,
    },
  };
}

function topupRefund(
  overrides: {
    sourceEventId?: string;
    sequence?: number;
    workspaceId?: string;
    purchaseRef?: string;
    refundId?: string;
    kind?: "full" | "partial";
    amountCents?: number;
    cumulativeAmountCents?: number;
  } = {},
): Record<string, unknown> {
  return {
    version: BILLING_EVENT_VERSION,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? "evt-topup-refund-1",
    workspaceId: overrides.workspaceId ?? WORKSPACE,
    sequence: overrides.sequence ?? 2,
    type: "credit.top_up_refunded",
    occurredAt: AT,
    effectiveAt: AT,
    payload: {
      purchaseRef: overrides.purchaseRef ?? "buy-1",
      refundId: overrides.refundId ?? "refund-1",
      kind: overrides.kind ?? "full",
      amountCents: overrides.amountCents ?? 1000,
      cumulativeAmountCents: overrides.cumulativeAmountCents ?? 1000,
    },
  };
}

type TopupLotFacts = {
  id: string;
  workspace_id: string;
  source: string;
  granted_micros: number;
  remaining_micros: number;
  expires_at: string | null;
  catalog_version_id: string | null;
  source_ref: string | null;
  created_at: string;
};

type TopupPurchaseFacts = {
  workspace_id: string;
  purchase_ref: string;
  lot_id: string;
  pack_id: string;
  pack_version_id: string;
  quantity: number;
  amount_cents: number;
  refunded_cents: number;
  purchased_at: string;
  created_at: string;
  updated_at: string;
};

function topupLot(database: TestD1, lotId: string): TopupLotFacts | null {
  return (
    database.raw
      .query<TopupLotFacts, [string]>(
        `SELECT id, workspace_id, source, granted_micros, remaining_micros, expires_at,
                catalog_version_id, source_ref, created_at
           FROM billing_credit_lots WHERE id = ?`,
      )
      .get(lotId) ?? null
  );
}

function topupPurchases(database: TestD1): TopupPurchaseFacts[] {
  return database.raw
    .query<TopupPurchaseFacts, []>(
      `SELECT workspace_id, purchase_ref, lot_id, pack_id, pack_version_id, quantity,
              amount_cents, refunded_cents, purchased_at, created_at, updated_at
         FROM billing_topup_purchases ORDER BY purchase_ref`,
    )
    .all();
}

function topupRevocations(database: TestD1): EntryFacts[] {
  return database.raw
    .query<EntryFacts, []>(
      `SELECT id, lot_id, kind, amount_micros FROM billing_credit_entries
        WHERE kind = 'revoke' ORDER BY id`,
    )
    .all();
}

function expectNoTopupEffect(database: TestD1): void {
  expect(factsOf(database).lots()).toEqual([]);
  expect(factsOf(database).entries()).toEqual([]);
  expect(topupPurchases(database)).toEqual([]);
  expect(factsOf(database).inbox()).toEqual([]);
}

describe("Wire 2 Top-Up purchase and refund", () => {
  test("a purchase mints one non-expiring top-up lot, its grant entry, a purchase row and a projection", async () => {
    const database = db();
    seedTopupVersion(database);

    expect(await applyOn(database, topupPurchase({ quantity: 2, amountCents: 2000 }))).toEqual({
      kind: "applied",
      sequence: 1,
      type: "credit.top_up_purchased",
    });
    const lotId = `top_up:${WORKSPACE}:buy-1`;
    expect(topupLot(database, lotId)).toEqual({
      id: lotId,
      workspace_id: WORKSPACE,
      source: "top_up",
      granted_micros: 200_000_000,
      remaining_micros: 200_000_000,
      expires_at: null,
      catalog_version_id: null,
      source_ref: "buy-1",
      created_at: AT,
    });
    expect(factsOf(database).entries()).toEqual([
      { id: `grant:${lotId}`, lot_id: lotId, kind: "grant", amount_micros: 200_000_000 },
    ]);
    expect(topupPurchases(database)).toEqual([
      {
        workspace_id: WORKSPACE,
        purchase_ref: "buy-1",
        lot_id: lotId,
        pack_id: "topup_100",
        pack_version_id: `topup_100:${AT}`,
        quantity: 2,
        amount_cents: 2000,
        refunded_cents: 0,
        purchased_at: AT,
        created_at: AT,
        updated_at: AT,
      },
    ]);
    expect(factsOf(database).inbox()).toEqual([
      { source_event_id: "evt-topup-1", sequence: 1, outcome: "applied" },
    ]);
    expect(await liveBalance(database)).toEqual({
      balanceMicros: 200_000_000,
      includedRemainingMicros: 0,
    });
  });

  test("purchase refuses unknown, mismatched, unpriced, future and oversize pack terms with no financial effect", async () => {
    {
      const database = db();
      seedTopupVersion(database);
      expect(
        await applyOn(
          database,
          topupPurchase({ packVersionId: `topup_100:2027-01-01T00:00:00.000Z` }),
        ),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("unknown") });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      database.raw
        .prepare(
          `INSERT INTO billing_topup_packs (
             id, name, credit_micros, max_quantity, sort_order, active, created_at, updated_at
           ) VALUES ('topup_other', 'Other', 100000000, 10, 20, 1, ?, ?)`,
        )
        .run(AT, AT);
      const otherVersion = seedTopupVersion(database, { packId: "topup_other" });
      expect(
        await applyOn(database, topupPurchase({ packId: "topup_100", packVersionId: otherVersion })),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("does not belong") });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      seedTopupVersion(database, { priceCents: null });
      expect(await applyOn(database, topupPurchase())).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("unpriced"),
      });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      const future = "2027-03-01T00:00:00.000Z";
      const version = seedTopupVersion(database, { effectiveFrom: future });
      expect(await applyOn(database, topupPurchase({ packVersionId: version }))).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("not yet effective"),
      });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      seedTopupVersion(database);
      expect(
        await applyOn(database, topupPurchase({ quantity: 11, amountCents: 11000 })),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("quantity") });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      seedTopupVersion(database, {
        creditMicros: Number.MAX_SAFE_INTEGER,
        maxQuantity: 2,
        priceCents: 1,
      });
      expect(
        await applyOn(database, topupPurchase({ quantity: 2, amountCents: 2 })),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("safe integer") });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      seedTopupVersion(database);
      expect(
        await applyOn(database, topupPurchase({ quantity: 2, amountCents: 1999 })),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("amountCents") });
      expectNoTopupEffect(database);
    }
    {
      const database = db();
      seedTopupVersion(database);
      for (const quantity of [0, 1.5]) {
        expect(
          await applyOn(database, topupPurchase({ quantity, amountCents: 1000 })),
        ).toEqual({ kind: "rejected", code: "payload", field: "quantity" });
        expectNoTopupEffect(database);
      }
    }
  });

  test("identical replay is duplicate and changed payload conflicts without a second financial effect", async () => {
    const database = db();
    seedTopupVersion(database);
    const purchase = topupPurchase({ quantity: 2, amountCents: 2000 });
    expect(await applyOn(database, purchase)).toEqual({
      kind: "applied",
      sequence: 1,
      type: "credit.top_up_purchased",
    });
    const before = {
      lots: factsOf(database).lots(),
      entries: factsOf(database).entries(),
      purchases: topupPurchases(database),
    };

    expect(await applyOn(database, purchase)).toEqual({ kind: "duplicate", sequence: 1 });
    expect(await applyOn(database, topupPurchase({ quantity: 1, amountCents: 1000 }))).toEqual({
      kind: "conflict",
    });

    expect({
      lots: factsOf(database).lots(),
      entries: factsOf(database).entries(),
      purchases: topupPurchases(database),
    }).toEqual(before);
    expect(factsOf(database).inbox()).toEqual([
      { source_event_id: "evt-topup-1", sequence: 1, outcome: "applied" },
    ]);
  });

  test("a distinct delivery reusing a purchaseRef with identical terms conflicts with no second effect", async () => {
    const database = db();
    seedTopupVersion(database);
    const purchase = topupPurchase({ quantity: 2, amountCents: 2000 });
    expect(await applyOn(database, purchase)).toEqual({
      kind: "applied",
      sequence: 1,
      type: "credit.top_up_purchased",
    });
    const before = {
      lots: factsOf(database).lots(),
      entries: factsOf(database).entries(),
      purchases: topupPurchases(database),
    };

    expect(
      await applyOn(
        database,
        topupPurchase({
          sourceEventId: "evt-topup-1-reuse",
          sequence: 2,
          quantity: 2,
          amountCents: 2000,
        }),
      ),
    ).toEqual({ kind: "conflict" });

    expect({
      lots: factsOf(database).lots(),
      entries: factsOf(database).entries(),
      purchases: topupPurchases(database),
    }).toEqual(before);
    expect(factsOf(database).inbox()).toEqual([
      { source_event_id: "evt-topup-1", sequence: 1, outcome: "applied" },
    ]);
  });

  test("a distinct delivery reusing a purchaseRef with changed terms conflicts with no second effect", async () => {
    const database = db();
    seedTopupVersion(database);
    expect(
      await applyOn(database, topupPurchase({ quantity: 2, amountCents: 2000 })),
    ).toEqual({
      kind: "applied",
      sequence: 1,
      type: "credit.top_up_purchased",
    });
    const before = {
      lots: factsOf(database).lots(),
      entries: factsOf(database).entries(),
      purchases: topupPurchases(database),
    };

    expect(
      await applyOn(
        database,
        topupPurchase({
          sourceEventId: "evt-topup-1-reuse",
          sequence: 2,
          quantity: 1,
          amountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "conflict" });

    expect({
      lots: factsOf(database).lots(),
      entries: factsOf(database).entries(),
      purchases: topupPurchases(database),
    }).toEqual(before);
    expect(factsOf(database).inbox()).toEqual([
      { source_event_id: "evt-topup-1", sequence: 1, outcome: "applied" },
    ]);
  });

  test("a concurrent purchase with the same purchaseRef conflicts and leaves one financial effect", async () => {
    const database = db();
    seedTopupVersion(database);
    const winner = topupPurchase({ sourceEventId: "evt-topup-win", sequence: 1, quantity: 2, amountCents: 2000 });
    const loser = topupPurchase({ sourceEventId: "evt-topup-lose", sequence: 2, quantity: 1, amountCents: 1000 });
    const racing = raceBeforeBatch(database, () => applyOn(database, winner));

    expect(await applyOn(racing, loser)).toEqual({ kind: "conflict" });

    expect(topupPurchases(database)).toHaveLength(1);
    expect(topupPurchases(database)[0]).toMatchObject({
      purchase_ref: "buy-1",
      lot_id: `top_up:${WORKSPACE}:buy-1`,
      quantity: 2,
      amount_cents: 2000,
    });
    expect(factsOf(database).lots()).toEqual([
      { id: `top_up:${WORKSPACE}:buy-1`, source: "top_up", remaining_micros: 200_000_000 },
    ]);
    expect(factsOf(database).entries()).toEqual([
      {
        id: `grant:top_up:${WORKSPACE}:buy-1`,
        lot_id: `top_up:${WORKSPACE}:buy-1`,
        kind: "grant",
        amount_micros: 200_000_000,
      },
    ]);
    expect(factsOf(database).inbox()).toEqual([
      { source_event_id: "evt-topup-win", sequence: 1, outcome: "applied" },
    ]);
  });

  test("refund treats amountCents as the original total and refuses unknown, mismatched and out-of-bounds states", async () => {
    const database = db();
    seedTopupVersion(database);
    await applyOn(database, topupPurchase({ quantity: 2, amountCents: 2000 }));
    const lotId = `top_up:${WORKSPACE}:buy-1`;

    const cases = [
      topupRefund({
        purchaseRef: "missing",
        sequence: 2,
        kind: "full",
        amountCents: 2000,
        cumulativeAmountCents: 2000,
      }),
      topupRefund({
        sequence: 2,
        kind: "partial",
        amountCents: 1500,
        cumulativeAmountCents: 500,
      }),
      topupRefund({
        sequence: 2,
        kind: "partial",
        amountCents: 2000,
        cumulativeAmountCents: 2001,
      }),
      topupRefund({
        sequence: 2,
        kind: "full",
        amountCents: 2000,
        cumulativeAmountCents: 1000,
      }),
    ];
    for (const event of cases) {
      expect(await applyOn(database, event)).toMatchObject({ kind: "refused" });
    }

    expect(topupPurchases(database)[0]?.refunded_cents).toBe(0);
    expect(topupLot(database, lotId)?.remaining_micros).toBe(200_000_000);
    expect(topupRevocations(database)).toEqual([]);
    expect(factsOf(database).inbox()).toEqual([
      { source_event_id: "evt-topup-1", sequence: 1, outcome: "applied" },
    ]);
  });

  test("partial and full refunds revoke exact cumulative shares of the purchased lot and stale cumulative is ignored", async () => {
    const database = db();
    seedTopupVersion(database);
    await applyOn(database, topupPurchase({ quantity: 2, amountCents: 2000 }));
    const lotId = `top_up:${WORKSPACE}:buy-1`;

    expect(
      await applyOn(
        database,
        topupRefund({
          sourceEventId: "evt-topup-refund-1",
          sequence: 2,
          kind: "partial",
          amountCents: 2000,
          cumulativeAmountCents: 500,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 2, type: "credit.top_up_refunded" });
    expect(topupLot(database, lotId)?.remaining_micros).toBe(150_000_000);
    expect(topupRevocations(database)).toEqual([
      {
        id: revocationId("gateway", "evt-topup-refund-1", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -50_000_000,
      },
    ]);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(500);
    expect(await liveBalance(database)).toEqual({
      balanceMicros: 150_000_000,
      includedRemainingMicros: 0,
    });

    expect(
      await applyOn(
        database,
        topupRefund({
          sourceEventId: "evt-topup-refund-2",
          sequence: 3,
          kind: "partial",
          amountCents: 2000,
          cumulativeAmountCents: 1500,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 3, type: "credit.top_up_refunded" });
    expect(topupLot(database, lotId)?.remaining_micros).toBe(50_000_000);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(1500);

    expect(
      await applyOn(
        database,
        topupRefund({
          sourceEventId: "evt-topup-refund-stale",
          sequence: 4,
          kind: "partial",
          amountCents: 2000,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "ignored_stale", sequence: 4 });
    expect(topupLot(database, lotId)?.remaining_micros).toBe(50_000_000);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(1500);
    expect(topupRevocations(database)).toHaveLength(2);

    expect(
      await applyOn(
        database,
        topupRefund({
          sourceEventId: "evt-topup-refund-full",
          sequence: 5,
          kind: "full",
          amountCents: 2000,
          cumulativeAmountCents: 2000,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 5, type: "credit.top_up_refunded" });
    expect(topupLot(database, lotId)?.remaining_micros).toBe(0);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(2000);
    expect(topupRevocations(database)).toEqual([
      {
        id: revocationId("gateway", "evt-topup-refund-1", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -50_000_000,
      },
      {
        id: revocationId("gateway", "evt-topup-refund-2", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -100_000_000,
      },
      {
        id: revocationId("gateway", "evt-topup-refund-full", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -50_000_000,
      },
    ]);
    expect(await liveBalance(database)).toEqual({
      balanceMicros: 0,
      includedRemainingMicros: 0,
    });

    expect(
      await applyOn(
        database,
        topupRefund({
          sourceEventId: "evt-topup-refund-full",
          sequence: 5,
          kind: "full",
          amountCents: 2000,
          cumulativeAmountCents: 2000,
        }),
      ),
    ).toEqual({ kind: "duplicate", sequence: 5 });
    expect(topupRevocations(database)).toHaveLength(3);
  });

  test("a refund touches no free, comp or other top-up lot and never drives the balance negative", async () => {
    const database = db();
    seedTopupVersion(database);
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('free:default:2026-12', ?, 'free', 100000000, 100000000,
                   '2027-01-01T00:00:00.000Z', 1, NULL, NULL, ?)`,
      )
      .run(WORKSPACE, AT);
    database.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('comp:g-1', ?, 'comp', 50000000, 50000000, NULL, 2, NULL, 'goodwill', ?)`,
      )
      .run(WORKSPACE, AT);
    await applyOn(
      database,
      topupPurchase({
        sourceEventId: "evt-topup-buy-2",
        sequence: 1,
        purchaseRef: "buy-2",
        quantity: 1,
        amountCents: 1000,
      }),
    );
    await applyOn(
      database,
      topupPurchase({
        sourceEventId: "evt-topup-buy-1",
        sequence: 2,
        purchaseRef: "buy-1",
        quantity: 1,
        amountCents: 1000,
      }),
    );

    expect(
      await applyOn(
        database,
        topupRefund({
          sourceEventId: "evt-topup-refund-full",
          sequence: 3,
          kind: "full",
          purchaseRef: "buy-1",
          amountCents: 1000,
          cumulativeAmountCents: 1000,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 3, type: "credit.top_up_refunded" });
    expect(topupLot(database, `top_up:${WORKSPACE}:buy-1`)?.remaining_micros).toBe(0);
    expect(topupLot(database, `top_up:${WORKSPACE}:buy-2`)?.remaining_micros).toBe(100_000_000);
    expect(topupLot(database, "free:default:2026-12")?.remaining_micros).toBe(100_000_000);
    expect(topupLot(database, "comp:g-1")?.remaining_micros).toBe(50_000_000);
    expect(await liveBalance(database)).toEqual({
      balanceMicros: 250_000_000,
      includedRemainingMicros: 100_000_000,
    });
  });

  test("a full refund after consumption revokes only the remaining top-up micros and never goes negative", async () => {
    const database = db();
    seedTopupVersion(database);
    await applyOn(database, topupPurchase({ quantity: 2, amountCents: 2000 }));
    const lotId = `top_up:${WORKSPACE}:buy-1`;
    await consume(database, 150_000_000);
    expect(topupLot(database, lotId)?.remaining_micros).toBe(50_000_000);

    expect(
      await applyOn(
        database,
        topupRefund({
          sequence: 2,
          kind: "full",
          amountCents: 2000,
          cumulativeAmountCents: 2000,
        }),
      ),
    ).toEqual({ kind: "applied", sequence: 2, type: "credit.top_up_refunded" });
    expect(topupLot(database, lotId)?.remaining_micros).toBe(0);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(2000);
    expect(topupRevocations(database)).toEqual([
      {
        id: revocationId("gateway", "evt-topup-refund-1", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -50_000_000,
      },
    ]);
    expect((await liveBalance(database)).balanceMicros).toBe(0);
  });

  test("a debit that moves the purchased lot before the refund batch aborts it and the retry revokes the live remainder", async () => {
    const database = db();
    const facts = factsOf(database);
    seedTopupVersion(database);
    await applyOn(database, topupPurchase({ quantity: 1, amountCents: 1000 }));
    const lotId = `top_up:${WORKSPACE}:buy-1`;
    const partial = topupRefund({
      sourceEventId: "evt-topup-refund-race",
      sequence: 2,
      kind: "partial",
      amountCents: 1000,
      cumulativeAmountCents: 500,
    });
    const racing = raceBeforeBatch(database, () => consume(database, 60_000_000));

    await expect(applyOn(racing, partial)).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );
    expect(facts.inbox().map((row) => row.source_event_id)).toEqual(["evt-topup-1"]);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(0);
    expect(topupRevocations(database)).toEqual([]);
    expect(topupLot(database, lotId)?.remaining_micros).toBe(40_000_000);

    expect(await applyOn(database, partial)).toEqual({
      kind: "applied",
      sequence: 2,
      type: "credit.top_up_refunded",
    });
    expect(topupLot(database, lotId)?.remaining_micros).toBe(20_000_000);
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(500);
    expect(topupRevocations(database)).toEqual([
      {
        id: revocationId("gateway", "evt-topup-refund-race", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -20_000_000,
      },
    ]);
  });

  test("a concurrent higher cumulative refund aborts the stale batch and its retry applies only the remaining delta", async () => {
    const database = db();
    seedTopupVersion(database);
    await applyOn(database, topupPurchase({ quantity: 1, amountCents: 1000 }));
    const lotId = `top_up:${WORKSPACE}:buy-1`;
    const loser = topupRefund({
      sourceEventId: "evt-topup-refund-a",
      sequence: 3,
      kind: "partial",
      amountCents: 1000,
      cumulativeAmountCents: 800,
    });
    const winner = topupRefund({
      sourceEventId: "evt-topup-refund-b",
      sequence: 2,
      kind: "partial",
      amountCents: 1000,
      cumulativeAmountCents: 500,
    });
    const racing = raceBeforeBatch(database, () => applyOn(database, winner));

    await expect(applyOn(racing, loser)).rejects.toThrow(
      /NOT NULL constraint failed: billing_credit_entries\.amount_micros/,
    );
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(500);
    expect(topupLot(database, lotId)?.remaining_micros).toBe(50_000_000);
    expect(topupRevocations(database)).toEqual([
      {
        id: revocationId("gateway", "evt-topup-refund-b", lotId),
        lot_id: lotId,
        kind: "revoke",
        amount_micros: -50_000_000,
      },
    ]);

    expect(await applyOn(database, loser)).toEqual({
      kind: "applied",
      sequence: 3,
      type: "credit.top_up_refunded",
    });
    expect(topupPurchases(database)[0]?.refunded_cents).toBe(800);
    expect(topupLot(database, lotId)?.remaining_micros).toBe(20_000_000);
    expect(topupRevocations(database)).toContainEqual({
      id: revocationId("gateway", "evt-topup-refund-a", lotId),
      lot_id: lotId,
      kind: "revoke",
      amount_micros: -30_000_000,
    });
  });
});
