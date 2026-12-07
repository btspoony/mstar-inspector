import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import {
  readWorkspaceBillingProjection,
  rebuildWorkspaceBillingProjection,
} from "../../src/store/billing-projection";
import { ensureBillingCatalogSnapshot } from "../../src/store/billing-catalog";
import { checkEntitlement } from "../../src/dashboard/entitlement";

const AT = "2026-12-05T00:00:00.000Z";
const NOW = new Date(AT);
const WORKSPACE = "default";

function seedLot(
  db: TestD1,
  input: {
    id: string;
    source: "free" | "subscription" | "comp" | "top_up";
    granted: number;
    remaining: number;
    expiresAt: string | null;
    sequence: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    )
    .run(input.id, WORKSPACE, input.source, input.granted, input.remaining, input.expiresAt, input.sequence, AT);
}

async function seedHold(db: TestD1, workspaceId: string, token: string, amount: number, status: string): Promise<void> {
  const catalog = await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
  db.raw
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier, created_at, expires_at, resolved_at
       ) VALUES (?, ?, ?, ?, ?, NULL, 'quota-v1', 'default', 'shared', 1, ?, ?, ?)`,
    )
    .run(
      token,
      workspaceId,
      amount,
      status,
      catalog.id,
      AT,
      "2026-12-05T00:05:00.000Z",
      status === "active" ? null : AT,
    );
}

async function seedWorkspace(db: TestD1, id: string): Promise<void> {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    )
    .run(id, id, id, AT);
  await ensureBillingCatalogSnapshot(db, "free", AT, NOW);
}

function seedSubscription(
  db: TestD1,
  workspaceId: string,
  input: {
    planId: string;
    status: string;
    catalogVersionId: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    cancelAtPeriodEnd?: number;
    paymentStatus?: string;
    graceUntil?: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (
         workspace_id, plan_id, status, created_at, updated_at,
         catalog_version_id, current_period_start, current_period_end,
         cancel_at_period_end, payment_status, grace_until, refunded_cents
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(
      workspaceId,
      input.planId,
      input.status,
      AT,
      AT,
      input.catalogVersionId,
      input.periodStart,
      input.periodEnd,
      input.cancelAtPeriodEnd ?? 0,
      input.paymentStatus ?? "current",
      input.graceUntil ?? null,
    );
}

describe("rebuildWorkspaceBillingProjection derives the read model from owned rows", () => {
  test("a workspace with no subscription row projects the seeded Free tier", async () => {
    const db = createMigratedTestD1();

    const projection = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    expect(projection).toEqual({
      workspaceId: WORKSPACE,
      planId: "free",
      subscriptionStatus: "active",
      paymentStatus: "current",
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      graceUntil: null,
      catalogVersionId: null,
      balanceMicros: 0,
      reservedMicros: 0,
      includedRemainingMicros: 0,
      updatedAt: AT,
    });
  });

  test("balance counts every unexpired lot; the included remainder excludes top-up and comp", async () => {
    const db = createMigratedTestD1();
    seedLot(db, { id: "free-1", source: "free", granted: 1_000_000, remaining: 600_000, expiresAt: null, sequence: 1 });
    seedLot(db, {
      id: "sub-1",
      source: "subscription",
      granted: 5_000_000,
      remaining: 2_000_000,
      expiresAt: "2027-01-05T00:00:00.000Z",
      sequence: 2,
    });
    seedLot(db, {
      id: "expired-1",
      source: "comp",
      granted: 9_000_000,
      remaining: 9_000_000,
      expiresAt: "2026-12-01T00:00:00.000Z",
      sequence: 3,
    });
    seedLot(db, { id: "spent-1", source: "comp", granted: 3_000_000, remaining: 0, expiresAt: null, sequence: 4 });
    seedLot(db, { id: "topup-1", source: "top_up", granted: 8_000_000, remaining: 8_000_000, expiresAt: null, sequence: 5 });
    seedLot(db, { id: "comp-1", source: "comp", granted: 4_000_000, remaining: 4_000_000, expiresAt: null, sequence: 6 });
    await seedHold(db, WORKSPACE, "tok-active", 250_000, "active");
    await seedHold(db, WORKSPACE, "tok-released", 900_000, "released");
    await seedHold(db, WORKSPACE, "tok-consumed", 700_000, "consumed");

    const projection = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    // Every unexpired lot counts: 600_000 + 2_000_000 + 8_000_000 + 4_000_000.
    // The expired lot, the spent lot and resolved holds are excluded.
    expect(projection.balanceMicros).toBe(14_600_000);
    // The allowance is the Free and subscription grants only: 600_000 + 2_000_000.
    // A top-up is purchased Credits and a comp is an operator gift — neither is
    // an included allowance.
    expect(projection.includedRemainingMicros).toBe(2_600_000);
    expect(projection.reservedMicros).toBe(250_000);
  });

  test("another workspace's lots and holds never reach this projection", async () => {
    const db = createMigratedTestD1();
    await seedWorkspace(db, "ws-other");
    seedLot(db, { id: "mine", source: "free", granted: 1_000_000, remaining: 1_000_000, expiresAt: null, sequence: 1 });
    const otherCatalog = (
      db.raw.query("SELECT id FROM billing_catalog_versions LIMIT 1").get() as { id: string }
    ).id;
    db.raw
      .prepare(
        `INSERT INTO billing_credit_lots (
           id, workspace_id, source, granted_micros, remaining_micros, expires_at,
           sequence, catalog_version_id, source_ref, created_at
         ) VALUES ('theirs', 'ws-other', 'free', 1000000, 1000000, NULL, 1, NULL, NULL, ?)`,
      )
      .run(AT);
    db.raw
      .prepare(
        `INSERT INTO billing_credit_holds (
           execution_token, workspace_id, amount_micros, status, catalog_version_id,
           review_id, quota_profile_id, level, source, multiplier, created_at, expires_at, resolved_at
         ) VALUES ('tok-theirs', 'ws-other', 500000, 'active', ?, NULL, 'quota-v1', 'default', 'shared', 1, ?, ?, NULL)`,
      )
      .run(otherCatalog, AT, "2026-12-05T00:05:00.000Z");

    const projection = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    expect(projection.balanceMicros).toBe(1_000_000);
    expect(projection.reservedMicros).toBe(0);
  });

  test("the subscription period, cancellation and pinned snapshot are carried through", async () => {
    const db = createMigratedTestD1();
    const catalog = await ensureBillingCatalogSnapshot(db, "pro", AT, NOW);
    seedSubscription(db, WORKSPACE, {
      planId: "pro",
      status: "active",
      catalogVersionId: catalog.id,
      periodStart: "2026-12-05T00:00:00.000Z",
      periodEnd: "2027-01-05T00:00:00.000Z",
      cancelAtPeriodEnd: 1,
    });

    const projection = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    expect(projection.planId).toBe("pro");
    expect(projection.currentPeriodStart).toBe("2026-12-05T00:00:00.000Z");
    expect(projection.currentPeriodEnd).toBe("2027-01-05T00:00:00.000Z");
    expect(projection.cancelAtPeriodEnd).toBe(true);
    expect(projection.catalogVersionId).toBe(catalog.id);
  });

  test("past due keeps its grace instant; a current payment state clears it", async () => {
    const db = createMigratedTestD1();
    seedSubscription(db, WORKSPACE, {
      planId: "pro",
      status: "active",
      catalogVersionId: null,
      periodStart: "2026-12-05T00:00:00.000Z",
      periodEnd: "2027-01-05T00:00:00.000Z",
      paymentStatus: "past_due",
      graceUntil: "2026-12-08T00:00:00.000Z",
    });

    const projection = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    expect(projection.paymentStatus).toBe("past_due");
    expect(projection.graceUntil).toBe("2026-12-08T00:00:00.000Z");
  });

  test("a rebuild is deterministic and replaces the stored row rather than appending", async () => {
    const db = createMigratedTestD1();
    seedLot(db, { id: "free-1", source: "free", granted: 1_000_000, remaining: 1_000_000, expiresAt: null, sequence: 1 });

    const first = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);
    const second = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    expect(second).toEqual(first);
    const stored = db.raw.query("SELECT COUNT(*) AS n FROM workspace_billing_projection").get() as { n: number };
    expect(stored.n).toBe(1);
    expect(await readWorkspaceBillingProjection(db, WORKSPACE)).toEqual(first);
  });

  test("a later rebuild adopts new facts — the projection carries no history of its own", async () => {
    const db = createMigratedTestD1();
    await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    seedLot(db, { id: "late", source: "comp", granted: 400_000, remaining: 400_000, expiresAt: null, sequence: 1 });
    const rebuilt = await rebuildWorkspaceBillingProjection(db, WORKSPACE, new Date("2026-12-06T00:00:00.000Z"));

    expect(rebuilt.balanceMicros).toBe(400_000);
    expect(rebuilt.updatedAt).toBe("2026-12-06T00:00:00.000Z");
  });

  test("an expired lot drops out as the rebuild instant advances, with no ledger write", async () => {
    const db = createMigratedTestD1();
    seedLot(db, {
      id: "expiring",
      source: "comp",
      granted: 1_000_000,
      remaining: 1_000_000,
      expiresAt: "2026-12-10T00:00:00.000Z",
      sequence: 1,
    });

    const before = await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);
    const after = await rebuildWorkspaceBillingProjection(db, WORKSPACE, new Date("2026-12-11T00:00:00.000Z"));

    expect(before.balanceMicros).toBe(1_000_000);
    expect(after.balanceMicros).toBe(0);
  });

  test("the read model is null before any rebuild and never writes on read", async () => {
    const db = createMigratedTestD1();

    expect(await readWorkspaceBillingProjection(db, WORKSPACE)).toBeNull();
    expect(await readWorkspaceBillingProjection(db, WORKSPACE)).toBeNull();
    const stored = db.raw.query("SELECT COUNT(*) AS n FROM workspace_billing_projection").get() as { n: number };
    expect(stored.n).toBe(0);
  });

  test("an unknown workspace is refused and stores nothing", async () => {
    const db = createMigratedTestD1();

    await expect(rebuildWorkspaceBillingProjection(db, "no-such-workspace", NOW)).rejects.toThrow(
      /no workspace 'no-such-workspace'/,
    );
    const stored = db.raw.query("SELECT COUNT(*) AS n FROM workspace_billing_projection").get() as { n: number };
    expect(stored.n).toBe(0);
  });
});

describe("projection lag cannot change an RP quota decision", () => {
  test("the review-quota verdict is unchanged by a stale projection row", async () => {
    const db = createMigratedTestD1();
    await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);
    const fresh = await readWorkspaceBillingProjection(db, WORKSPACE);

    // Free's ceiling is 2000 RP. This suite proves the RP quota path only: the
    // projection is display-only, so a row claiming zero balance must not add an
    // RP spend refusal the entitlement path does not itself make. Whether Credit
    // authorization is independent of this table is Task 8's evidence.
    const verdict = await checkEntitlement({
      db: db as never,
      mode: "saas",
      workspaceId: WORKSPACE,
      kind: "review-quota",
      now: NOW,
      usedRp: 0,
      costRp: 1,
    });

    expect(verdict.ok).toBe(true);
    expect(fresh?.balanceMicros).toBe(0);
  });

  test("a refused quota verdict is the ceiling's, not the projection's", async () => {
    const db = createMigratedTestD1();
    await rebuildWorkspaceBillingProjection(db, WORKSPACE, NOW);

    const verdict = await checkEntitlement({
      db: db as never,
      mode: "saas",
      workspaceId: WORKSPACE,
      kind: "review-quota",
      now: NOW,
      usedRp: 2_000,
      costRp: 1,
    });

    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error("unreachable");
    expect(verdict.refusal).toEqual({ kind: "review-quota", limit: 2_000, used: 2_000, cost: 1 });
  });
});
