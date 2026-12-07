import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  applyBillingEvent,
  applyOperatorCreditGrant,
  applyOperatorPlanOverride,
  type BillingEventOutcome,
} from "../../src/store/billing-events";
import { setWorkspacePlan } from "../../src/admin/workspaces";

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
    planId?: string;
    periodStart?: string;
    periodEnd?: string;
  } = {},
): Record<string, unknown> {
  return {
    version: 1,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? "evt-1",
    workspaceId: WORKSPACE,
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

function lifecycle(
  type: "subscription.canceled" | "subscription.past_due" | "subscription.recovered" | "subscription.expired",
  overrides: { sourceEventId?: string; sequence?: number; effectiveAt?: string } = {},
): Record<string, unknown> {
  return {
    version: 1,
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
    kind?: "full" | "partial";
    amountCents?: number;
    cumulativeAmountCents?: number;
  } = {},
): Record<string, unknown> {
  return {
    version: 1,
    source: "gateway",
    sourceEventId: overrides.sourceEventId ?? "evt-refund-1",
    workspaceId: WORKSPACE,
    sequence: overrides.sequence ?? 3,
    type: "subscription.refunded",
    occurredAt: AT,
    effectiveAt: AT,
    payload: {
      refundId: overrides.sourceEventId ?? "ref-1",
      kind: overrides.kind ?? "full",
      amountCents: overrides.amountCents ?? 2000,
      cumulativeAmountCents: overrides.cumulativeAmountCents ?? 2000,
    },
  };
}

function applyOn(db: TestD1, event: Record<string, unknown>, actorLogin?: string): Promise<BillingEventOutcome> {
  return applyBillingEvent(db, { event, ...(actorLogin === undefined ? {} : { actorLogin }) }, NOW);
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
    expect(await applyOn(database, started())).toEqual({ kind: "duplicate" });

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
    expect(facts.lots().map((lot) => lot.id)).toEqual([`subscription:sub-new:${AT}`]);
    expect(facts.inbox().map((row) => row.outcome)).toEqual(["ignored_stale", "applied"]);

    // The first application recorded it, so a replay is a duplicate no-op and
    // never a second inbox row.
    expect(await applyOn(database, stale)).toEqual({ kind: "duplicate" });
    expect(facts.inbox()).toHaveLength(2);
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
    );
    expect(renewed).toEqual({ kind: "applied", sequence: 2, type: "subscription.renewed" });

    expect(facts.lots()).toEqual([
      { id: `subscription:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: `subscription:sub-1:${PERIOD_END}`, source: "subscription", remaining_micros: INCLUDED_MICROS },
    ]);
    expect(facts.entries().filter((entry) => entry.kind === "expire").map((entry) => entry.lot_id)).toEqual([
      `subscription:sub-1:${AT}`,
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

    // A replay of the same order number is stale evidence: a retired period is
    // never silently revived by a competing transition.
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
    ).toEqual({ kind: "ignored_stale", sequence: 2 });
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
      { id: `subscription:sub-1:${AT}`, source: "subscription", remaining_micros: 0 },
      { id: "topup:manual", source: "top_up", remaining_micros: 30_000_000 },
    ]);
    expect(facts.entries().filter((entry) => entry.kind === "expire").map((entry) => entry.lot_id)).toEqual([
      `subscription:sub-1:${AT}`,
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

  test("a cumulative refund that moves backwards is refused", async () => {
    const database = db();
    pricePaidPeriod(database);
    await applyOn(database, started());
    await applyOn(database, refund({ kind: "partial", amountCents: 1000, cumulativeAmountCents: 1000 }));

    expect(
      await applyOn(
        database,
        refund({ sourceEventId: "ref-2", sequence: 4, kind: "partial", amountCents: 500, cumulativeAmountCents: 500 }),
      ),
    ).toEqual({ kind: "refused", reason: "cumulative refunded amount cannot move backwards" });
  });
});

describe("operator writers are explicit and audited", () => {
  test("the comp grant mints one comp lot, never a top-up, with its audit row", async () => {
    const database = db();
    const facts = factsOf(database);

    const { grantId } = await applyOperatorCreditGrant(database, {
      workspaceId: WORKSPACE,
      amountMicros: 25_000_000,
      expiresAt: "2027-01-05T00:00:00.000Z",
      reason: "support courtesy",
      actorLogin: "Support-Bot",
      now: AT,
    });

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

  test("a comp grant refuses a non-positive or unsafe amount", async () => {
    const database = db();
    for (const amountMicros of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(
        applyOperatorCreditGrant(database, {
          workspaceId: WORKSPACE,
          amountMicros,
          expiresAt: null,
          reason: "why not",
          actorLogin: "Support-Bot",
          now: AT,
        }),
      ).rejects.toThrow(/positive safe-integer/);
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
            version: 1,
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
      version: 1,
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
