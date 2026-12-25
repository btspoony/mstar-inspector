import { describe, expect, test } from "bun:test";
import { createMigratedTestD1, type TestD1 } from "./helpers";
import { createWorkspace } from "../../src/dashboard/workspace-store";
import {
  planFreeMonthlyGrant,
  readCreditBalance,
  resolveEffectiveCreditPosition,
} from "../../src/store/billing-credits";
import { readWorkspaceBillingProjection } from "../../src/store/billing-projection";
import {
  authorizeReviewExecution,
  releaseCreditAuthorization,
  type AuthorizeReviewExecutionInput,
} from "../../src/store/review-credits";
import type { D1Like, D1StatementLike } from "../../src/store/types";

// Fixed instants: migration 0121 schedules its large-base profile for the first
// day of the NEXT month at fixture time, so the profile in force here is the
// one seeded by `db()` below (2026-11-01) — base 10/20/60, 1 Credit = 20 RP.
// At the default BYOK rate (500 bps) that is exactly 0.025 / 0.05 / 0.15
// Credits for Quick / Standard / Deep.
const AT = "2026-12-05T00:00:00.000Z";
const NOW = new Date(AT);
const WORKSPACE = "default";
const PROFILE_EFFECTIVE = "2026-11-01T00:00:00.000Z";
const PERIOD_START = "2026-11-15T00:00:00.000Z";
const PERIOD_END = "2026-12-15T00:00:00.000Z";

/** The production-shaped schema plus the large-base profile this suite prices under. */
function db(byokRateBps = 500): TestD1 {
  const database = createMigratedTestD1();
  database.raw
    .prepare(
      `INSERT INTO quota_profiles (
         id, version, effective_from, base_quick, base_standard, base_deep,
         rp_per_credit, byok_rate_bps, notes, created_at, created_by
       ) VALUES (
         'quota-large-base', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
         ?, 10, 20, 60, 20, ?, 'fixture', ?, 'migration')`,
    )
    .run(PROFILE_EFFECTIVE, byokRateBps, AT);
  database.raw
    .prepare(
      `INSERT INTO quota_profile_plans (profile_id, plan_id, monthly_rp) VALUES
         ('quota-large-base', 'free', 2000), ('quota-large-base', 'pro', 20000)`,
    )
    .run();
  return database;
}

function authInput(overrides: Partial<AuthorizeReviewExecutionInput> = {}): AuthorizeReviewExecutionInput {
  return {
    mode: "saas",
    workspaceId: WORKSPACE,
    reviewId: "review-1",
    executionToken: "exec-1",
    level: "quick",
    source: "shared",
    multiplier: 1,
    now: NOW,
    ...overrides,
  };
}

function seedCatalog(database: TestD1, id: string, planId: string): void {
  database.raw
    .prepare(
      `INSERT INTO billing_catalog_versions (
         id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
         shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
         byok_rate_bps, created_at
       ) VALUES (?, ?, ?, 0, 5, 0, 0, 100000000, 0, 20, 500, ?)`,
    )
    .run(id, planId, PERIOD_START, PERIOD_START);
  database.raw
    .prepare(
      `INSERT INTO workspace_subscriptions (
         workspace_id, plan_id, status, created_at, updated_at,
         catalog_version_id, current_period_start, current_period_end
       ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?)`,
    )
    .run(WORKSPACE, planId, AT, AT, id, PERIOD_START, PERIOD_END);
}

function seedLot(database: TestD1, id: string, micros: number): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_lots (
         id, workspace_id, source, granted_micros, remaining_micros, expires_at,
         sequence, catalog_version_id, source_ref, created_at
       ) VALUES (?, ?, 'comp', ?, ?, NULL, 1, NULL, NULL, ?)`,
    )
    .run(id, WORKSPACE, micros, micros, AT);
}

function holdOf(database: TestD1, executionToken: string): Record<string, unknown> | null {
  return database.raw
    .query(
      `SELECT execution_token, workspace_id, amount_micros, status, catalog_version_id, review_id,
              expires_at, resolved_at
         FROM billing_credit_holds WHERE execution_token = ?`,
    )
    .get(executionToken) as Record<string, unknown> | null;
}

describe("authorizeReviewExecution — pinned, fail-closed preflight", () => {
  test("a normally created Free workspace's active Free row authorizes and replays", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO users (id, github_login, role, created_at) VALUES ('u-created', 'octocat', 'member', ?)`,
      )
      .run(AT);
    // The production writer always persists an active Free subscription row.
    expect(
      await createWorkspace(
        database,
        {
          id: "ws-created",
          name: "Created",
          userId: "u-created",
          githubLogin: "octocat",
          createdAt: AT,
        },
        "saas",
      ),
    ).toBe(true);
    expect(
      database.raw
        .query(`SELECT plan_id, status FROM workspace_subscriptions WHERE workspace_id = 'ws-created'`)
        .get(),
    ).toEqual({ plan_id: "free", status: "active" });

    const input = authInput({ workspaceId: "ws-created" });
    const first = await authorizeReviewExecution(database, input);
    expect(first.kind).toBe("authorized");
    // The active Free row is the Free tier, not a paid takeover.
    expect(await authorizeReviewExecution(database, input)).toEqual(first);
    expect(holdOf(database, "exec-1")).toMatchObject({
      workspace_id: "ws-created",
      status: "active",
    });
  });

  test("a shared review reserves its RP price converted to Credits", async () => {
    const database = db();
    const result = await authorizeReviewExecution(database, authInput());

    expect(result.kind).toBe("authorized");
    if (result.kind !== "authorized") throw new Error("expected an authorization");
    // ceil(10 × 1) = 10 RP at 20 RP per Credit = 0.5 Credits.
    expect(result.amountMicros).toBe(500_000);
    expect(result.quotaProfileId).toBe("quota-large-base");

    expect(holdOf(database, "exec-1")).toMatchObject({
      workspace_id: WORKSPACE,
      amount_micros: 500_000,
      status: "active",
      review_id: "review-1",
    });
    expect(holdOf(database, "exec-1")!.catalog_version_id).toBeString();
    const balance = await readCreditBalance(database, WORKSPACE, NOW);
    expect(balance.reservedMicros).toBe(500_000);
  });

  test("own-key prices scale with the actual level at the default rate", async () => {
    const database = db();
    const expected = { quick: 25_000, default: 50_000, deep: 150_000 };
    for (const level of ["quick", "default", "deep"] as const) {
      const result = await authorizeReviewExecution(
        database,
        authInput({ level, source: "byok", executionToken: `exec-${level}`, reviewId: `review-${level}` }),
      );
      if (result.kind !== "authorized") throw new Error(`expected ${level} to authorize`);
      // 0.025 / 0.05 / 0.15 Credits — base × 1e6 × 500 ÷ (10_000 × 20).
      expect(result.amountMicros).toBe(expected[level]);
    }
  });

  test("the pinned rate is the profile's: 0 and 0.15 both price, and the multiplier is 1", async () => {
    const free = db(0);
    const zero = await authorizeReviewExecution(
      free,
      authInput({ source: "byok", multiplier: 4 }),
    );
    if (zero.kind !== "authorized") throw new Error("expected a zero-rate authorization");
    expect(zero.amountMicros).toBe(0);
    expect(holdOf(free, "exec-1")).toMatchObject({ amount_micros: 0, status: "active" });

    const premium = db(1500);
    const priced = await authorizeReviewExecution(premium, authInput({ source: "byok", multiplier: 4 }));
    if (priced.kind !== "authorized") throw new Error("expected a priced authorization");
    // The owner multiplier never scales an own-key charge: 10 × 1e6 × 1500 ÷ 2e5.
    expect(priced.amountMicros).toBe(75_000);
  });

  test("an amount past the available balance is refused and writes no hold", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-small", 100);

    const result = await authorizeReviewExecution(database, authInput({ source: "byok" }));

    expect(result).toEqual({ kind: "refused", refusal: "insufficient-credits" });
    expect(holdOf(database, "exec-1")).toBeNull();
  });

  test("concurrent authorizations cannot reserve the same Credits twice", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-exact", 500_000);

    const [first, second] = await Promise.all([
      authorizeReviewExecution(database, authInput()),
      authorizeReviewExecution(database, authInput({ executionToken: "exec-2" })),
    ]);

    const kinds = [first.kind, second.kind].sort();
    expect(kinds).toEqual(["authorized", "refused"]);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get(),
    ).toEqual({ n: 1 });
  });

  test("self-hosted returns before any billing read", async () => {
    const guarded = {
      prepare() {
        throw new Error("self-hosted performed a billing read");
      },
      batch() {
        throw new Error("self-hosted performed a billing write");
      },
    } as unknown as D1Like;

    const result = await authorizeReviewExecution(guarded, authInput({ mode: "self-hosted" }));

    expect(result).toEqual({ kind: "self-hosted" });
  });

  test("a price factor outside the RP domain is refused before any reservation", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
         ) VALUES ('cat-pro', 'pro', ?, 0, 5, 0, 0, 1, 0, 20, 500, ?)`,
      )
      .run(PERIOD_START, AT);
    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at,
           catalog_version_id, current_period_start, current_period_end
         ) VALUES (?, 'pro', 'active', ?, ?, 'cat-pro', ?, ?)`,
      )
      .run(WORKSPACE, AT, AT, PERIOD_START, PERIOD_END);

    for (const multiplier of [0, null]) {
      expect(await authorizeReviewExecution(database, authInput({ multiplier }))).toEqual({
        kind: "refused",
        refusal: "price-out-of-domain",
      });
      expect(holdOf(database, "exec-1")).toBeNull();
    }
  });

  test("a paid period without its pinned snapshot is refused", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    database.raw
      .prepare(`UPDATE workspace_subscriptions SET catalog_version_id = NULL WHERE workspace_id = ?`)
      .run(WORKSPACE);
    seedLot(database, "lot-1", 500_000);

    const result = await authorizeReviewExecution(database, authInput());

    expect(result).toEqual({ kind: "refused", refusal: "billing-period-unconfigured" });
    expect(holdOf(database, "exec-1")).toBeNull();
  });

  test("a past-due period is refused once its grace deadline has passed, and admitted before it", async () => {
    const late = db();
    seedCatalog(late, "cat-pro", "pro");
    seedLot(late, "lot-1", 500_000);
    late.raw
      .prepare(
        `UPDATE workspace_subscriptions
            SET payment_status = 'past_due', grace_until = '2026-12-01T00:00:00.000Z'
          WHERE workspace_id = ?`,
      )
      .run(WORKSPACE);

    expect(await authorizeReviewExecution(late, authInput())).toEqual({
      kind: "refused",
      refusal: "not-entitled",
    });
    expect(holdOf(late, "exec-1")).toBeNull();

    const graceful = db();
    seedCatalog(graceful, "cat-pro", "pro");
    seedLot(graceful, "lot-1", 500_000);
    graceful.raw
      .prepare(
        `UPDATE workspace_subscriptions
            SET payment_status = 'past_due', grace_until = '2026-12-06T00:00:00.000Z'
          WHERE workspace_id = ?`,
      )
      .run(WORKSPACE);

    expect((await authorizeReviewExecution(graceful, authInput())).kind).toBe("authorized");
  });

  test("a lapsed paid period or expired grace refuses not-entitled without a Free grant", async () => {
    for (const payment of [
      { payment_status: "current", grace_until: null, current_period_end: "2026-12-01T00:00:00.000Z" },
      { payment_status: "past_due", grace_until: "2026-12-01T00:00:00.000Z", current_period_end: PERIOD_END },
    ]) {
      const database = db();
      seedCatalog(database, "cat-pro", "pro");
      seedLot(database, "lot-1", 500_000);
      database.raw
        .prepare(
          `UPDATE workspace_subscriptions
              SET payment_status = ?, grace_until = ?, current_period_end = ?
            WHERE workspace_id = ?`,
        )
        .run(payment.payment_status, payment.grace_until, payment.current_period_end, WORKSPACE);

      expect(await authorizeReviewExecution(database, authInput())).toEqual({
        kind: "refused",
        refusal: "not-entitled",
      });
      expect(holdOf(database, "exec-1")).toBeNull();
      expect(
        database.raw
          .query("SELECT COUNT(*) AS n FROM billing_credit_lots WHERE id = ?")
          .get("free:default:2026-12"),
      ).toEqual({ n: 0 });
    }
  });

  test("a replayed preflight keeps its first reservation and reserved amount", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-1", 500_000);

    const first = await authorizeReviewExecution(database, authInput());
    const replay = await authorizeReviewExecution(database, authInput());

    if (first.kind !== "authorized" || replay.kind !== "authorized") {
      throw new Error("expected both preflights to authorize");
    }
    expect(replay.amountMicros).toBe(first.amountMicros);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get(),
    ).toEqual({ n: 1 });
    expect((await readCreditBalance(database, WORKSPACE, NOW)).reservedMicros).toBe(500_000);
  });

  test("release surrenders the reservation once and refreshes the available balance", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-1", 500_000);
    await authorizeReviewExecution(database, authInput());
    expect((await readCreditBalance(database, WORKSPACE, NOW)).availableMicros).toBe(0);

    await releaseCreditAuthorization(database, "exec-1", NOW);
    const released = holdOf(database, "exec-1")!;
    expect(released.status).toBe("released");
    expect(released.resolved_at).toBe(AT);
    expect((await readCreditBalance(database, WORKSPACE, NOW)).availableMicros).toBe(500_000);

    // A second release is a no-op: nothing is re-stamped.
    await releaseCreditAuthorization(database, "exec-1", new Date("2026-12-06T00:00:00.000Z"));
    expect(holdOf(database, "exec-1")).toEqual(released);

    const projection = database.raw
      .query(`SELECT reserved_micros, updated_at FROM workspace_billing_projection WHERE workspace_id = ?`)
      .get(WORKSPACE) as { reserved_micros: number; updated_at: string };
    expect(projection).toEqual({ reserved_micros: 0, updated_at: AT });
  });

  test("release never touches a consumed reservation", async () => {
    const database = db();
    await authorizeReviewExecution(database, authInput());
    database.raw
      .prepare(
        `UPDATE billing_credit_holds SET status = 'consumed', resolved_at = ? WHERE execution_token = 'exec-1'`,
      )
      .run(AT);

    await releaseCreditAuthorization(database, "exec-1", NOW);

    expect(holdOf(database, "exec-1")).toMatchObject({ status: "consumed", resolved_at: AT });
  });
});

describe("authorizeReviewExecution — pinned terms and identities", () => {
  test("the frozen snapshot's conversion and BYOK rate price the review, not a newer profile", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-1", 1_000_000);
    // A newer profile lands before the preflight with a much higher own-key
    // rate; the paid period's frozen snapshot keeps 500 bps.
    database.raw
      .prepare(
        `INSERT INTO quota_profiles (
           id, version, effective_from, base_quick, base_standard, base_deep,
           rp_per_credit, byok_rate_bps, notes, created_at, created_by
         ) VALUES ('quota-rate-change', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
                   '2026-12-04T00:00:00.000Z', 10, 20, 60, 2, 1500, 'fixture', ?, 'migration')`,
      )
      .run(AT);

    const result = await authorizeReviewExecution(database, authInput({ level: "deep", source: "byok" }));

    if (result.kind !== "authorized") throw new Error(`expected an authorization, got ${result.kind}`);
    // 60 × 1e6 × 500 ÷ (10_000 × 20) from the SNAPSHOT; the profile's 1500 bps
    // and its own 2 RP-per-Credit never enter the conversion.
    expect(result.amountMicros).toBe(150_000);
    expect(holdOf(database, "exec-1")!.catalog_version_id).toBe("cat-pro");
  });

  test("a replay that changes the level or the source is refused", async () => {
    const database = db();
    const first = await authorizeReviewExecution(database, authInput());
    expect(first.kind).toBe("authorized");

    await expect(authorizeReviewExecution(database, authInput({ level: "deep" }))).rejects.toThrow(
      /different review identity/,
    );
    await expect(authorizeReviewExecution(database, authInput({ source: "byok" }))).rejects.toThrow(
      /different review identity/,
    );
  });

  test("a replay returns the stored pins instead of re-pricing them", async () => {
    const database = db();
    const first = await authorizeReviewExecution(database, authInput());
    if (first.kind !== "authorized") throw new Error(`expected an authorization, got ${first.kind}`);

    // A newer profile would price the same review ten times heavier; the stored
    // reservation is still the answer.
    database.raw
      .prepare(
        `INSERT INTO quota_profiles (
           id, version, effective_from, base_quick, base_standard, base_deep,
           rp_per_credit, byok_rate_bps, notes, created_at, created_by
         ) VALUES ('quota-after', (SELECT COALESCE(MAX(version), 0) + 1 FROM quota_profiles),
                   '2026-12-04T00:00:00.000Z', 100, 200, 600, 2, 1500, 'fixture', ?, 'migration')`,
      )
      .run(AT);

    expect(await authorizeReviewExecution(database, authInput())).toEqual(first);
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get()).toEqual({ n: 1 });
  });

  test("a replay answers without the caller's current price factor, returning the pinned one", async () => {
    const database = db();
    const first = await authorizeReviewExecution(database, authInput());
    if (first.kind !== "authorized") throw new Error(`expected an authorization, got ${first.kind}`);

    // An unreadable factor, or one an operator changed meanwhile, names no
    // different identity: the reservation's own pin stands.
    for (const multiplier of [null, 4]) {
      expect(await authorizeReviewExecution(database, authInput({ multiplier }))).toEqual(first);
    }
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get()).toEqual({ n: 1 });
  });

  test("a Free replay across months only requires the workspace to still be Free", async () => {
    const database = db();
    const first = await authorizeReviewExecution(database, authInput());
    if (first.kind !== "authorized") throw new Error(`expected an authorization, got ${first.kind}`);

    const later = await authorizeReviewExecution(
      database,
      authInput({ now: new Date("2027-02-05T00:00:00.000Z") }),
    );

    expect(later).toEqual(first);
    // The replay did not mint the later month's Free grant.
    expect(database.raw.query("SELECT id FROM billing_credit_lots").all()).toEqual([
      { id: "free:default:2026-12" },
    ]);
  });

  test("a paid takeover refuses a Free replay", async () => {
    const database = db();
    const first = await authorizeReviewExecution(database, authInput());
    if (first.kind !== "authorized") throw new Error(`expected an authorization, got ${first.kind}`);

    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at, current_period_end
         ) VALUES (?, 'pro', 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(WORKSPACE, AT, AT);

    expect(await authorizeReviewExecution(database, authInput())).toEqual({
      kind: "refused",
      refusal: "billing-period-unconfigured",
    });
  });

  test("a past-due grace deadline admits after the period end, while the grace holds", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-comp", 500_000);
    // PERIOD_END is beyond AT; move the recorded end before AT and keep the
    // pinned grace after it. The grace deadline, not the period end, governs.
    database.raw
      .prepare(
        `UPDATE workspace_subscriptions
            SET payment_status = 'past_due',
                current_period_end = '2026-12-01T00:00:00.000Z',
                grace_until = '2026-12-08T00:00:00.000Z'
          WHERE workspace_id = ?`,
      )
      .run(WORKSPACE);

    expect((await authorizeReviewExecution(database, authInput())).kind).toBe("authorized");
  });

  test("a replay after a refund refuses even though a comp lot would cover it", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-comp", 500_000);
    const first = await authorizeReviewExecution(database, authInput());
    expect(first.kind).toBe("authorized");

    database.raw
      .prepare(`UPDATE workspace_subscriptions SET status = 'refunded' WHERE workspace_id = ?`)
      .run(WORKSPACE);

    expect(await authorizeReviewExecution(database, authInput())).toEqual({
      kind: "refused",
      refusal: "billing-period-unconfigured",
    });
  });

  test("a Free preflight mints the lot the effective read advertised as pending", async () => {
    const database = db();
    const planned = await planFreeMonthlyGrant(database, WORKSPACE, NOW);
    const before = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);
    expect(before.pendingFreeGrant).toEqual({
      amountMicros: planned.amountMicros,
      expiresAt: planned.expiresAt,
    });

    const decision = await authorizeReviewExecution(database, authInput());
    expect(decision.kind).toBe("authorized");
    expect(
      database.raw
        .query(
          `SELECT id, granted_micros, expires_at, catalog_version_id
             FROM billing_credit_lots WHERE workspace_id = ?`,
        )
        .get(WORKSPACE),
    ).toEqual({
      id: planned.lotId,
      granted_micros: planned.amountMicros,
      expires_at: planned.expiresAt,
      catalog_version_id: planned.snapshotId,
    });
    const after = await resolveEffectiveCreditPosition(database, WORKSPACE, "free", NOW);
    expect(after.pendingFreeGrant).toBeNull();
    expect(after.reservedMicros).toBe(500_000);
  });

  test("the operator's unlimited tier authorizes with no hold and no ledger entry", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at, current_period_end
         ) VALUES (?, 'unlimited', 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(WORKSPACE, AT, AT);

    expect(await resolveEffectiveCreditPosition(database, WORKSPACE, "unlimited", NOW)).toEqual({
      balanceMicros: 0,
      reservedMicros: 0,
      includedRemainingMicros: 0,
      pendingFreeGrant: null,
    });
    expect(await authorizeReviewExecution(database, authInput())).toEqual({ kind: "unlimited" });
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get()).toEqual({ n: 0 });
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_entries").get()).toEqual({ n: 0 });
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_lots").get()).toEqual({ n: 0 });
  });

  test("the unlimited tier answers before any price factor is required", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan_id, status, created_at, updated_at, current_period_end
         ) VALUES (?, 'unlimited', 'active', ?, ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(WORKSPACE, AT, AT);

    // The operator tier is non-commercial: an unreadable bot row cannot turn
    // it into a refusal.
    expect(await authorizeReviewExecution(database, authInput({ multiplier: null }))).toEqual({
      kind: "unlimited",
    });
    expect(database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get()).toEqual({ n: 0 });
  });

  test("the reservation refreshes the billing projection in the same batch", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-1", 500_000);

    await authorizeReviewExecution(database, authInput());

    const projection = await readWorkspaceBillingProjection(database, WORKSPACE);
    expect(projection?.balanceMicros).toBe(500_000);
    expect(projection?.reservedMicros).toBe(500_000);
    expect(projection?.updatedAt).toBe(AT);
  });

  test("a hold that belongs to another workspace is refused before any identity check", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    database.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
         VALUES ('other', 'other', 'Other', NULL, ?, NULL)`,
      )
      .run(AT);
    seedHoldFor(database, { token: "exec-1", workspaceId: "other", catalogId: "cat-pro" });

    await expect(authorizeReviewExecution(database, authInput())).rejects.toThrow(/another workspace/);
  });

  test("a losing concurrent twin from another workspace is refused after the insert", async () => {
    const database = db();
    database.raw
      .prepare(
        `INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at)
         VALUES ('other', 'other', 'Other', NULL, ?, NULL)`,
      )
      .run(AT);
    database.raw
      .prepare(
        `INSERT INTO billing_catalog_versions (
           id, plan_id, effective_from, price_cents, included_members, apps_per_workspace,
           shared_bot_allowed, included_credit_micros, credits_unlimited, rp_per_credit,
           byok_rate_bps, created_at
         ) VALUES ('cat-other', 'free', ?, 0, 5, 0, 0, 100000000, 0, 20, 500, ?)`,
      )
      .run(AT, AT);
    // The early read sees nothing; the other writer's row lands before the
    // guarded insert runs and is what the read-back finds.
    const racing = holdInsertRace(database, () => {
      seedHoldFor(database, { token: "exec-1", workspaceId: "other", catalogId: "cat-other" });
    });

    await expect(authorizeReviewExecution(racing, authInput())).rejects.toThrow(/another workspace/);
  });

  test("a losing concurrent twin whose period was revoked is refused, not authorized", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-comp", 500_000);
    const racing = holdInsertRace(database, () => {
      seedHoldFor(database, {
        token: "exec-1",
        workspaceId: WORKSPACE,
        catalogId: "cat-pro",
        periodStart: PERIOD_START,
      });
      database.raw
        .prepare(`UPDATE workspace_subscriptions SET status = 'refunded' WHERE workspace_id = ?`)
        .run(WORKSPACE);
    });

    expect(await authorizeReviewExecution(racing, authInput())).toEqual({
      kind: "refused",
      refusal: "billing-period-unconfigured",
    });
  });

  test("a refund between the hold commit and its recheck releases the new hold", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-comp", 500_000);

    const result = await authorizeReviewExecution(refundOnSubscriptionRecheck(database), authInput());

    expect(result).toEqual({ kind: "refused", refusal: "billing-period-unconfigured" });
    // The reservation this call opened is surrendered with its projection, so
    // the comp Credits are available immediately instead of until the sweep.
    expect(holdOf(database, "exec-1")).toMatchObject({ status: "released", resolved_at: AT });
    expect((await readCreditBalance(database, WORKSPACE, NOW)).availableMicros).toBe(500_000);
    expect((await readWorkspaceBillingProjection(database, WORKSPACE))?.reservedMicros).toBe(0);
  });

  test("a refund landing between the entitlement read and the hold insert refuses", async () => {
    const database = db();
    seedCatalog(database, "cat-pro", "pro");
    seedLot(database, "lot-comp", 500_000);
    // The remaining comp lot would cover the charge, so only the period guard
    // can refuse this authorization.
    const refunded = holdInsertRace(database, () => {
      database.raw
        .prepare(`UPDATE workspace_subscriptions SET status = 'refunded' WHERE workspace_id = ?`)
        .run(WORKSPACE);
    });
    const result = await authorizeReviewExecution(refunded, authInput());

    expect(result).toEqual({ kind: "refused", refusal: "billing-period-unconfigured" });
    expect(holdOf(database, "exec-1")).toBeNull();
  });
});

/**
 * A D1 face whose hold INSERT first runs `before` — the concurrent writer or
 * revocation that lands between the preflight's reads and its guarded write.
 */
function holdInsertRace(database: TestD1, before: () => void): D1Like {
  const wrap = (statement: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => wrap(statement.bind(...values)),
    first: <T,>() => statement.first<T>(),
    all: <T,>() => statement.all<T>(),
    run: async <T,>() => {
      before();
      return statement.run<T>();
    },
  });
  return {
    prepare: (query: string) =>
      query.includes("INSERT INTO billing_credit_holds")
        ? wrap(database.prepare(query))
        : database.prepare(query),
    batch: (statements: D1StatementLike[]) => database.batch(statements),
  };
}

/**
 * A D1 face that refunds the subscription on the SECOND read of it: the
 * preflight's entitlement read is the first, the post-insert recheck the second.
 */
function refundOnSubscriptionRecheck(database: TestD1): D1Like {
  let reads = 0;
  const wrap = (statement: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => wrap(statement.bind(...values)),
    first: async <T,>() => {
      reads += 1;
      if (reads === 2) {
        database.raw
          .prepare(`UPDATE workspace_subscriptions SET status = 'refunded' WHERE workspace_id = ?`)
          .run(WORKSPACE);
      }
      return statement.first<T>();
    },
    all: <T,>() => statement.all<T>(),
    run: <T,>() => statement.run<T>(),
  });
  return {
    prepare: (query: string) =>
      query.includes("FROM workspace_subscriptions")
        ? wrap(database.prepare(query))
        : database.prepare(query),
    batch: (statements: D1StatementLike[]) => database.batch(statements),
  };
}

/** One reservation row for `token`, written the way another execution's preflight would. */
function seedHoldFor(
  database: TestD1,
  input: { token: string; workspaceId: string; catalogId: string; periodStart?: string },
): void {
  database.raw
    .prepare(
      `INSERT INTO billing_credit_holds (
         execution_token, workspace_id, amount_micros, status, catalog_version_id,
         review_id, quota_profile_id, level, source, multiplier, period_start,
         subscription_ref, created_at, expires_at, resolved_at
       ) VALUES (?, ?, 300000, 'active', ?, 'review-1', 'quota-v1', 'quick', 'shared', 1, ?, NULL, ?, ?, NULL)`,
    )
    .run(
      input.token,
      input.workspaceId,
      input.catalogId,
      input.periodStart ?? null,
      AT,
      "2026-12-06T00:00:00.000Z",
    );
}

describe("authorizeReviewExecution — serving-segment attribution", () => {
  function holdAttribution(database: TestD1, token: string) {
    return database.raw
      .query(`SELECT bot_id, segment_id FROM billing_credit_holds WHERE execution_token = ?`)
      .get(token) as { bot_id: string | null; segment_id: string | null } | null;
  }

  test("a segment hold stores bot_id and segment_id and a replay returns them", async () => {
    const database = db();
    const input = authInput({ botId: "bot-a", segmentId: "attempt-1:bot-a" });

    const first = await authorizeReviewExecution(database, input);
    expect(first.kind).toBe("authorized");
    if (first.kind !== "authorized") throw new Error("expected an authorization");
    expect(first.botId).toBe("bot-a");
    expect(first.segmentId).toBe("attempt-1:bot-a");
    expect(holdAttribution(database, "exec-1")).toEqual({
      bot_id: "bot-a",
      segment_id: "attempt-1:bot-a",
    });

    expect(await authorizeReviewExecution(database, input)).toEqual(first);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get(),
    ).toEqual({ n: 1 });
  });

  test("a replay that names a different bot or segment throws", async () => {
    const database = db();
    const first = await authorizeReviewExecution(
      database,
      authInput({ botId: "bot-a", segmentId: "attempt-1:bot-a" }),
    );
    expect(first.kind).toBe("authorized");

    await expect(
      authorizeReviewExecution(database, authInput({ botId: "bot-b", segmentId: "attempt-1:bot-a" })),
    ).rejects.toThrow(/different bot/);
    await expect(
      authorizeReviewExecution(database, authInput({ botId: "bot-a", segmentId: "attempt-1:bot-b" })),
    ).rejects.toThrow(/different segment/);
    expect(
      database.raw.query("SELECT COUNT(*) AS n FROM billing_credit_holds").get(),
    ).toEqual({ n: 1 });
  });

  test("a hold written without attribution replays for callers that omit it", async () => {
    const database = db();
    const first = await authorizeReviewExecution(database, authInput());
    expect(first.kind).toBe("authorized");
    if (first.kind !== "authorized") throw new Error("expected an authorization");
    expect(first.botId).toBeUndefined();
    expect(first.segmentId).toBeUndefined();
    expect(holdAttribution(database, "exec-1")).toEqual({ bot_id: null, segment_id: null });
    expect(await authorizeReviewExecution(database, authInput())).toEqual(first);
  });
});
